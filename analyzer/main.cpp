#include <clang/AST/ASTConsumer.h>
#include <clang/AST/ODRHash.h>
#include <clang/AST/Mangle.h>
#include <clang/Basic/Version.h>
#include <clang/AST/RecursiveASTVisitor.h>
#include <clang/Frontend/CompilerInstance.h>
#include <clang/Frontend/FrontendActions.h>
#include <clang/Index/USRGeneration.h>
#include <clang/Lex/Preprocessor.h>
#include <clang/Lex/PreprocessorOptions.h>
#include <clang/Lex/PPCallbacks.h>
#include <clang/Lex/Lexer.h>
#include <llvm/ADT/DenseMap.h>
#include <llvm/ADT/StringMap.h>
#include <llvm/ADT/StringSet.h>
#include <llvm/Support/FileSystem.h>
#include <llvm/Support/SHA256.h>
#include <llvm/ADT/StringExtras.h>
#include <clang/Tooling/CompilationDatabase.h>
#include <clang/Tooling/Tooling.h>
#include <llvm/Support/CommandLine.h>
#include <llvm/Support/raw_ostream.h>

#include <algorithm>
#include <cstdio>
#include <fstream>
#include <optional>
#include <memory>
#include <string>
#include <vector>
#include <set>

namespace {

llvm::cl::OptionCategory Category("CodeWeave analyzer options");
llvm::cl::opt<std::string> CompilationDatabasePath(
    "compilation-database", llvm::cl::desc("Directory containing compile_commands.json"),
    llvm::cl::Required, llvm::cl::cat(Category));
llvm::cl::opt<std::string> OutputPath("output", llvm::cl::desc("JSONL output path"),
                                      llvm::cl::Required, llvm::cl::cat(Category));
llvm::cl::opt<std::string> ProjectRoot("project-root", llvm::cl::desc("Allowed physical source root"),
                                       llvm::cl::Required, llvm::cl::cat(Category));
llvm::cl::opt<unsigned> FactProtocol("fact-protocol", llvm::cl::init(2), llvm::cl::cat(Category));

std::string escapeJson(llvm::StringRef value) {
  std::string out;
  for (char c : value) {
    switch (c) {
    case '\\': out += "\\\\"; break;
    case '"': out += "\\\""; break;
    case '\n': out += "\\n"; break;
    case '\r': out += "\\r"; break;
    case '\t': out += "\\t"; break;
    default:
      if (static_cast<unsigned char>(c) < 0x20) {
        char buffer[7];
        snprintf(buffer, sizeof(buffer), "\\u%04x", static_cast<unsigned char>(c));
        out += buffer;
      } else {
        out += c;
      }
    }
  }
  return out;
}

std::string quoted(llvm::StringRef value) { return "\"" + escapeJson(value) + "\""; }

std::vector<std::string> explicitDefines(llvm::ArrayRef<std::string> args) {
  llvm::StringMap<bool> eligible;
  for (size_t i = 1; i < args.size(); ++i) {
    llvm::StringRef arg(args[i]);
    if (!arg.starts_with("-D") && !arg.starts_with("-U")) continue;
    const bool defined = arg.starts_with("-D");
    arg = arg.drop_front(2);
    if (arg.empty() && i + 1 < args.size()) arg = args[++i];
    const auto lhs = arg.split('=').first;
    const auto name = lhs.split('(').first;
    if (name.empty()) continue;
    auto [entry, inserted] = eligible.try_emplace(name, defined && lhs == name);
    if (!inserted) entry->second = false;
  }
  std::vector<std::string> names;
  for (const auto &entry : eligible)
    if (entry.second) names.push_back(entry.getKey().str());
  return names;
}

std::optional<std::string> usrFor(const clang::Decl *decl) {
  if (!decl) return std::nullopt;
  llvm::SmallString<256> usr;
  if (clang::index::generateUSRForDecl(decl->getCanonicalDecl(), usr)) return std::nullopt;
  return std::string(usr.str());
}

std::string canonicalPath(llvm::StringRef path);
llvm::DenseMap<clang::FileID, std::string> atlasPaths;
llvm::DenseMap<clang::FileID, std::string> atlasDigests;

std::string physicalPath(clang::SourceLocation location, clang::SourceManager &sourceManager) {
  const auto spelling = sourceManager.getSpellingLoc(location);
  const auto file = sourceManager.getFileLoc(spelling);
  if (FactProtocol == 4 && file.isValid()) {
    auto [entry, inserted] = atlasPaths.try_emplace(sourceManager.getFileID(file));
    if (inserted) {
      const auto filename = sourceManager.getFilename(file);
      if (!filename.empty()) entry->second = canonicalPath(filename);
    }
    return entry->second;
  }
  const auto filename = sourceManager.getFilename(file);
  return filename.empty() ? std::string() : canonicalPath(filename);
}

bool hasPhysicalAnchor(clang::SourceLocation location, clang::SourceManager &sm) {
  if (location.isInvalid() || !location.isFileID()) return false;
  const auto [file, offset] = sm.getDecomposedLoc(location);
  if (!sm.getFileEntryForID(file) || physicalPath(location, sm).empty()) return false;
  bool invalid = false;
  const auto buffer = sm.getBufferData(file, &invalid);
  return !invalid && offset <= buffer.size();
}

bool allowedPath(llvm::StringRef path) {
  const std::string root = ProjectRoot;
  return path == root || (path.starts_with(root) && path.size() > root.size() && path[root.size()] == '/');
}

clang::SourceLocation entityAnchor(clang::SourceLocation location, clang::SourceManager &sm) {
  const auto spelling = sm.getSpellingLoc(location);
  if (FactProtocol != 4) return spelling;
  // Keep real spelling locations, including external ones. Only generated
  // tokens can fall back to a project expansion.
  if (spelling.isValid() && sm.getFileEntryForID(sm.getFileID(spelling)))
    return hasPhysicalAnchor(spelling, sm) ? spelling : clang::SourceLocation();
  if (!location.isMacroID()) return {};
  const auto expansion = sm.getExpansionLoc(location);
  return hasPhysicalAnchor(expansion, sm) && allowedPath(physicalPath(expansion, sm)) ?
             expansion : clang::SourceLocation();
}

std::string digest(llvm::StringRef content) {
  const auto hash = llvm::SHA256::hash(llvm::arrayRefFromStringRef(content));
  return llvm::toHex(llvm::ArrayRef<uint8_t>(hash), true);
}

std::string bufferDigest(clang::FileID file, llvm::StringRef content) {
  if (FactProtocol != 4) return digest(content);
  auto [entry, inserted] = atlasDigests.try_emplace(file);
  if (inserted) entry->second = digest(content);
  return entry->second;
}
std::string currentTU;
std::unique_ptr<clang::MangleContext> currentMangler;
std::string canonicalPath(llvm::StringRef path) {
  llvm::SmallString<256> real;
  if (llvm::sys::fs::real_path(path, real)) return std::string(path);
  return std::string(real.str());
}

std::string identityFor(const clang::FunctionDecl *decl, clang::SourceManager &sourceManager) {
  auto usr = usrFor(decl).value_or(std::string());
  // Clang USRs encode a closure's physical source offset. Its compiler ABI
  // identity is scoped to the enclosing declaration and survives line moves.
  // Keep legacy protocol2 unchanged; do not correlate anonymous sites by name.
  if (FactProtocol >= 3 && currentMangler) {
    if (const auto *method = llvm::dyn_cast<clang::CXXMethodDecl>(decl)) {
      if (method->getParent()->isLambda() || method->getParent()->isLocalClass()) {
        std::string mangled;
        llvm::raw_string_ostream stream(mangled);
        if (const auto *constructor = llvm::dyn_cast<clang::CXXConstructorDecl>(decl))
          currentMangler->mangleName(clang::GlobalDecl(constructor, clang::Ctor_Complete), stream);
        else if (const auto *destructor = llvm::dyn_cast<clang::CXXDestructorDecl>(decl))
          currentMangler->mangleName(clang::GlobalDecl(destructor, clang::Dtor_Complete), stream);
        else currentMangler->mangleName(clang::GlobalDecl(decl), stream);
        stream.flush();
        usr = "c:local-abi:" + mangled;
      }
    }
  }
  bool localToTU = !decl->hasExternalFormalLinkage();
  // A closure/local class inside an external inline function has the enclosing
  // function's ODR identity, even though its method has no formal linkage.
  for (const auto *context = decl->getDeclContext(); context; context = context->getParent()) {
    if (const auto *enclosing = llvm::dyn_cast<clang::FunctionDecl>(context)) {
      localToTU = !enclosing->hasExternalFormalLinkage();
    }
  }
  if (localToTU) {
    return usr + "@file=" + physicalPath(entityAnchor(decl->getLocation(), sourceManager), sourceManager) +
           "@tu=" + currentTU;
  }
  return usr;
}

std::optional<unsigned> calleeOffset(const clang::CallExpr *call, clang::SourceManager &sm) {
  auto *expr = call->getCallee()->IgnoreParenImpCasts();
  clang::SourceLocation loc;
  if (auto *ref = llvm::dyn_cast<clang::DeclRefExpr>(expr)) loc = ref->getLocation();
  if (auto *member = llvm::dyn_cast<clang::MemberExpr>(expr)) loc = member->getMemberLoc();
  if (loc.isInvalid() || loc.isMacroID()) return std::nullopt;
  return sm.getFileOffset(loc);
}

class CalleeOffsets : public clang::RecursiveASTVisitor<CalleeOffsets> {
public:
  clang::SourceManager &sm;
  std::set<unsigned> offsets;
  explicit CalleeOffsets(clang::SourceManager &manager) : sm(manager) {}
  bool VisitCallExpr(clang::CallExpr *call) {
    if (auto offset = calleeOffset(call, sm)) offsets.insert(*offset);
    return true;
  }
};

std::string rangeJson(clang::SourceRange range, clang::ASTContext &context,
                      const std::set<unsigned> &mask = {}) {
  auto &sm = context.getSourceManager();
  auto begin = range.getBegin(), end = range.getEnd();
  if (begin.isInvalid() || end.isInvalid() || begin.isMacroID() || end.isMacroID()) return "null";
  if (!allowedPath(physicalPath(begin, sm))) return "null";
  end = clang::Lexer::getLocForEndOfToken(end, 0, sm, context.getLangOpts());
  if (end.isInvalid() || sm.getFileID(begin) != sm.getFileID(end)) return "null";
  unsigned start = sm.getFileOffset(begin), stop = sm.getFileOffset(end);
  auto buffer = sm.getBufferData(sm.getFileID(begin));
  if (stop < start || stop > buffer.size()) return "null";
  std::string tokens;
  auto loc = begin;
  while (sm.getFileOffset(loc) < stop) {
    clang::Token token;
    if (clang::Lexer::getRawToken(loc, token, sm, context.getLangOpts(), true)) break;
    auto offset = sm.getFileOffset(token.getLocation());
    if (offset >= stop || !token.getLength()) break;
    if (!token.is(clang::tok::comment)) {
      auto spelling = mask.count(offset) ? "@callee" : clang::Lexer::getSpelling(token, sm, context.getLangOpts());
      tokens += std::to_string(spelling.size()) + ":" + spelling + ";";
    }
    loc = token.getLocation().getLocWithOffset(token.getLength());
  }
  return "{\"file\":" + quoted(physicalPath(begin, sm)) + ",\"begin\":" + std::to_string(start) +
      ",\"end\":" + std::to_string(stop) + ",\"sha256\":" + quoted(digest(buffer.slice(start, stop))) +
      ",\"buffer_sha256\":" + quoted(bufferDigest(sm.getFileID(begin), buffer)) +
      ",\"token_sha256\":" + quoted(digest(tokens)) + "}";
}

llvm::StringRef entityKind(const clang::NamedDecl *decl) {
  if (const auto *function = llvm::dyn_cast<clang::FunctionDecl>(decl))
    return function->isCXXClassMember() ? "method" : "function";
  if (decl->isImplicit()) return {};
  if (llvm::isa<clang::NamespaceDecl>(decl)) return "namespace";
  if (llvm::isa<clang::FieldDecl>(decl)) return "field";
  if (const auto *variable = llvm::dyn_cast<clang::VarDecl>(decl)) {
    if (variable->isStaticDataMember()) return "field";
  }
  if (const auto *record = llvm::dyn_cast<clang::RecordDecl>(decl)) {
    if (record->isClass()) return "class";
    if (record->isStruct()) return "struct";
  }
  return {};
}

bool structureLocalToTU(const clang::NamedDecl *decl) {
  if (const auto *space = llvm::dyn_cast<clang::NamespaceDecl>(decl))
    return space->isAnonymousNamespace() || space->isInAnonymousNamespace();
  if (decl->isInAnonymousNamespace()) return true;
  if (const auto *field = llvm::dyn_cast<clang::FieldDecl>(decl)) decl = field->getParent();
  bool local = !decl->hasExternalFormalLinkage();
  for (const auto *parent = decl->getDeclContext(); parent; parent = parent->getParent()) {
    if (const auto *enclosing = llvm::dyn_cast<clang::FunctionDecl>(parent))
      local = !enclosing->hasExternalFormalLinkage();
  }
  return local;
}

const clang::NamedDecl *atlasParent(const clang::NamedDecl *decl, clang::SourceManager &sm) {
  for (const auto *parent = decl->getDeclContext(); parent; parent = parent->getParent()) {
    const auto *named = llvm::dyn_cast<clang::NamedDecl>(clang::Decl::castFromDeclContext(parent));
    if (!named || entityKind(named).empty()) continue;
    named = llvm::cast<clang::NamedDecl>(named->getCanonicalDecl());
    return allowedPath(physicalPath(entityAnchor(named->getLocation(), sm), sm)) ? named : nullptr;
  }
  return nullptr;
}

const clang::NamedDecl *definitionFor(const clang::NamedDecl *decl) {
  if (const auto *function = llvm::dyn_cast<clang::FunctionDecl>(decl)) return function->getDefinition();
  if (const auto *record = llvm::dyn_cast<clang::RecordDecl>(decl)) return record->getDefinition();
  if (const auto *variable = llvm::dyn_cast<clang::VarDecl>(decl)) return variable->getDefinition();
  if (llvm::isa<clang::FieldDecl>(decl)) return decl;
  // Reopened namespaces have no unique definition across translation units.
  return nullptr;
}

std::string atlasSignature(const clang::NamedDecl *decl, llvm::StringRef kind, llvm::StringRef name,
                           const clang::PrintingPolicy &policy) {
  if (const auto *declarator = llvm::dyn_cast<clang::DeclaratorDecl>(decl))
    return declarator->getType().getAsString(policy);
  return kind.str() + " " + name.str();
}

class Emitter {
public:
  explicit Emitter(std::ostream &out) : out_(out) {}

  std::vector<std::string> commandDefines;
  std::optional<std::vector<std::string>> unusedDefines;

  void beginUnit() {
    unusedDefines.reset();
    atlasPaths.clear();
    atlasDigests.clear();
    identities_.clear();
    entities_.clear();
    relations_.clear();
  }

  void file(llvm::StringRef path, clang::FileID file, llvm::StringRef content) {
    out_ << "{\"schema\":" << FactProtocol << ",\"type\":\"file\",\"tu\":" << quoted(currentTU)
         << ",\"path\":" << quoted(path) << ",\"sha256\":" << quoted(bufferDigest(file, content))
         << ",\"content_hex\":" << (allowedPath(path) ? quoted(llvm::toHex(content)) : "null") << "}\n";
  }

  void relation(llvm::StringRef kind, llvm::StringRef source, llvm::StringRef target,
                clang::SourceLocation location, clang::SourceManager &sm) {
    if (source.empty() || target.empty() || !allowedPath(physicalPath(location, sm))) return;
    const auto fact = "\"kind\":" + quoted(kind) + ",\"source\":" + quoted(source) +
                      ",\"target\":" + quoted(target) + ",\"location\":" + locationJson(location, sm);
    if (!relations_.insert(fact).second) return;
    out_ << "{\"schema\":" << FactProtocol << ",\"type\":\"relation\",\"tu\":" << quoted(currentTU)
         << "," << fact << "}\n";
  }

  std::string entity(const clang::NamedDecl *decl, clang::ASTContext &context) {
    auto &sourceManager = context.getSourceManager();
    const auto *canonical = llvm::cast<clang::NamedDecl>(decl->getCanonicalDecl());
    const auto kind = entityKind(canonical);
    if (kind.empty()) return {};
    const auto location = entityAnchor(canonical->getLocation(), sourceManager);
    if (!allowedPath(physicalPath(location, sourceManager))) return {};
    const auto *function = llvm::dyn_cast<clang::FunctionDecl>(decl);
    const bool atlas = FactProtocol == 4;
    Identity id;
    if (atlas) {
      id = atlasId(decl, sourceManager);
      if (id.semantic.empty() || id.usr.empty()) return {};
      if (!entities_.insert(id.usr).second) return id.usr;
    } else {
      const auto usr = usrFor(decl);
      if (!usr || !function) return {};
      id = {*usr, identityFor(function, sourceManager)};
    }
    auto name = canonical->getQualifiedNameAsString();
    if (atlas && name.empty()) name = "(anonymous " + kind.str() + ")";
    const auto *definition = definitionFor(canonical);
    out_ << "{\"schema\":" << FactProtocol << ",\"type\":\"entity\",\"tu\":" << quoted(currentTU)
         << ",\"usr\":" << quoted(id.usr) << ",\"semantic_usr\":" << quoted(id.semantic)
         << ",\"name\":" << quoted(name) << ",\"kind\":" << quoted(kind)
         << ",\"declaration\":" << locationJson(location, sourceManager) << ",\"definition\":";
    const auto definedAt = definition ? entityAnchor(definition->getLocation(), sourceManager) : clang::SourceLocation();
    if (definedAt.isValid() && !physicalPath(definedAt, sourceManager).empty())
      out_ << locationJson(definedAt, sourceManager);
    else
      out_ << "null";

    out_ << ",\"definition_odr\":";
    if (definition) {
      clang::ODRHash hash;
      if (const auto *definedFunction = llvm::dyn_cast<clang::FunctionDecl>(definition))
        hash.AddFunctionDecl(definedFunction);
      else if (const auto *record = llvm::dyn_cast<clang::CXXRecordDecl>(definition))
        hash.AddCXXRecordDecl(record);
      else if (const auto *record = llvm::dyn_cast<clang::RecordDecl>(definition))
        hash.AddRecordDecl(record);
      else
        hash.AddSubDecl(definition);
      out_ << hash.CalculateHash();
    } else out_ << "null";

    if (FactProtocol >= 3) {
      CalleeOffsets masks(sourceManager);
      if (const auto *definedFunction = llvm::dyn_cast_or_null<clang::FunctionDecl>(definition)) {
        if (definedFunction->hasBody()) masks.TraverseStmt(definedFunction->getBody());
      }
      const auto range = definition ? rangeJson(definition->getSourceRange(), context) : "null";
      const bool external = function ? function->hasExternalFormalLinkage() : !structureLocalToTU(decl);
      out_ << ",\"linkage\":" << quoted(external ? "external" : "internal")
           << ",\"owner_tu\":" << quoted(currentTU)
           << ",\"definition_range\":" << range
           << ",\"normalized_definition\":" << (masks.offsets.empty() ? range :
                   rangeJson(definition->getSourceRange(), context, masks.offsets));
    }

    const clang::NamedDecl *parent = nullptr;
    std::string parentId;
    if (atlas) {
      parent = atlasParent(canonical, sourceManager);
      if (parent) parentId = atlasId(parent, sourceManager).usr;
      out_ << ",\"signature\":" << quoted(atlasSignature(canonical, kind, name, context.getPrintingPolicy()))
           << ",\"parent_usr\":" << (parentId.empty() ? "null" : quoted(parentId));
    }
    out_ << "}\n";
    if (atlas) {
      if (parent && llvm::isa<clang::RecordDecl>(parent) &&
          clang::Decl::castFromDeclContext(canonical->getDeclContext())->getCanonicalDecl() == parent)
        relation("member", id.usr, parentId, location, sourceManager);
      if (const auto *record = llvm::dyn_cast_or_null<clang::CXXRecordDecl>(definition)) {
        for (const auto &base : record->bases()) {
          const auto *target = base.getType()->getAsCXXRecordDecl();
          if (target && !base.getType()->isDependentType())
            relation("inherits", id.usr, entity(target, context), base.getBeginLoc(), sourceManager);
        }
      }
    }
    return id.usr;
  }

  void call(const clang::CallExpr *call, const clang::FunctionDecl *caller,
            clang::ASTContext &context) {
    auto &sourceManager = context.getSourceManager();
    const auto location = sourceManager.getExpansionLoc(call->getExprLoc());
    const auto physical = physicalPath(location, sourceManager);
    if (physical.empty() || !allowedPath(physical)) return;
    const clang::FunctionDecl *callee = call->getDirectCallee();
    std::string dispatch = call->isTypeDependent() || call->isValueDependent()
                               ? "unknown-dependent" : "unknown-function-pointer";
    if (callee) {
      dispatch = "direct";
      if (const auto *method = llvm::dyn_cast<clang::CXXMethodDecl>(callee)) {
        if (method->isVirtual()) {
          const auto *member = llvm::dyn_cast<clang::MemberExpr>(call->getCallee()->IgnoreParenImpCasts());
          if (!member || !member->hasQualifier()) dispatch = "virtual";
        }
      }
    }
    auto callerId = FactProtocol == 4 ? atlasId(caller, sourceManager).usr : identityFor(caller, sourceManager);
    out_ << "{\"schema\":" << FactProtocol << ",\"type\":\"call\",\"tu\":" << quoted(currentTU) << ",\"caller_usr\":" << quoted(callerId);
    out_ << ",\"target_usr\":";
    if (callee) {
      auto targetId = FactProtocol == 4 ? atlasId(callee, sourceManager).usr : identityFor(callee, sourceManager);
      out_ << (FactProtocol == 4 && targetId.empty() ? "null" : quoted(targetId));
    } else out_ << "null";
    out_ << ",\"dispatch\":" << quoted(dispatch)
         << ",\"location\":" << locationJson(location, sourceManager)
         << ",\"spelling\":" << callSpellingJson(call->getExprLoc(), sourceManager)
         << ",\"expansion_chain\":[";
    auto macro = call->getExprLoc();
    bool first = true;
    while (macro.isMacroID()) {
      if (!first) out_ << ",";
      first = false;
      const auto range = sourceManager.getImmediateExpansionRange(macro);
      out_ << "[" << callSpellingJson(range.getBegin(), sourceManager)
           << "," << callSpellingJson(range.getEnd(), sourceManager) << "]";
      macro = sourceManager.getImmediateMacroCallerLoc(macro);
    }
    out_ << "]";
    if (FactProtocol >= 3) {
      std::set<unsigned> masks;
      if (auto offset = calleeOffset(call, sourceManager)) masks.insert(*offset);
      out_ << ",\"syntax\":" << (masks.empty() ? "null" : rangeJson(call->getSourceRange(), context, masks));
    }
    out_ << "}\n";
  }

private:
  struct Identity {
    std::string semantic;
    std::string usr;
  };

  const Identity &atlasId(const clang::NamedDecl *decl, clang::SourceManager &sm) {
    const auto *canonical = llvm::cast<clang::NamedDecl>(decl->getCanonicalDecl());
    auto [entry, inserted] = identities_.try_emplace(canonical);
    auto &id = entry->second;
    if (!inserted) return id;
    id.semantic = usrFor(canonical).value_or(std::string());
    if (const auto *function = llvm::dyn_cast<clang::FunctionDecl>(canonical)) {
      id.usr = identityFor(function, sm);
    } else if (!id.semantic.empty()) {
      id.usr = id.semantic;
      if (structureLocalToTU(canonical))
        id.usr += "@file=" + physicalPath(entityAnchor(canonical->getLocation(), sm), sm) + "@tu=" + currentTU;
    }
    return id;
  }

  std::string callSpellingJson(clang::SourceLocation location, clang::SourceManager &sm) const {
    const auto spelling = sm.getSpellingLoc(location);
    // Token pasting and command-line defines can spell a token in a
    // compiler buffer with no corresponding file fact.
    if (FactProtocol == 4 && !hasPhysicalAnchor(spelling, sm)) return "null";
    return locationJson(spelling, sm);
  }

  std::string locationJson(clang::SourceLocation location,
                           clang::SourceManager &sourceManager) const {
    const auto spelling = sourceManager.getSpellingLoc(location);
    bool invalid = false;
    const auto line = sourceManager.getSpellingLineNumber(spelling, &invalid);
    const auto column = sourceManager.getSpellingColumnNumber(spelling, &invalid);
    const auto offset = sourceManager.getFileOffset(spelling);
    const auto file = sourceManager.getFileID(spelling);
    return "{\"file\":" + quoted(physicalPath(spelling, sourceManager)) + ",\"line\":" +
           std::to_string(invalid ? 0 : line) + ",\"column\":" +
           std::to_string(invalid ? 0 : column) + ",\"offset\":" + std::to_string(offset) + ",\"sha256\":" +
           quoted(bufferDigest(file, sourceManager.getBufferData(file))) + "}";
  }
  std::ostream &out_;
  llvm::DenseMap<const clang::NamedDecl *, Identity> identities_;
  llvm::StringSet<> entities_;
  llvm::StringSet<> relations_;
};

class IncludeFacts : public clang::PPCallbacks {
public:
  IncludeFacts(clang::CompilerInstance &compiler, Emitter &emitter)
      : pp_(compiler.getPreprocessor()), sm_(pp_.getSourceManager()), emitter_(emitter) {
    const auto &options = compiler.getPreprocessorOpts();
    const auto &headers = compiler.getHeaderSearchOpts();
    if (!compiler.getFrontendOpts().ModuleFiles.empty() || !headers.PrebuiltModuleFiles.empty() ||
        !headers.PrebuiltModulePaths.empty() || !options.ImplicitPCHInclude.empty() ||
        !options.PCHThroughHeader.empty() || options.PrecompiledPreambleBytes.first)
      return;
    for (const auto &name : emitter.commandDefines) unused_.try_emplace(name, false);
  }

  void InclusionDirective(clang::SourceLocation location, const clang::Token &, llvm::StringRef, bool,
                          clang::CharSourceRange, clang::OptionalFileEntryRef file, llvm::StringRef,
                          llvm::StringRef, const clang::Module *module, clang::SrcMgr::CharacteristicKind) override {
    if (module) unused_.clear();
    if (!file) return;
    const auto source = physicalPath(location, sm_);
    if (!allowedPath(source)) return;
    const auto target = canonicalPath(file->getName());
    if (allowedPath(target)) emitter_.relation("include", source, target, location, sm_);
  }

  void MacroDefined(const clang::Token &name, const clang::MacroDirective *directive) override {
    if (unused_.empty()) return;
    const auto found = unused_.find(identifier(name));
    if (found == unused_.end()) return;
    const auto file = sm_.getFileID(sm_.getSpellingLoc(name.getLocation()));
    if (!found->second && file == pp_.getPredefinesFileID() &&
        !directive->getMacroInfo()->isFunctionLike())
      found->second = true;
    else
      unused_.erase(found);
  }

  void MacroUndefined(const clang::Token &name, const clang::MacroDefinition &,
                      const clang::MacroDirective *) override { forget(name); }
  void MacroExpands(const clang::Token &name, const clang::MacroDefinition &,
                    clang::SourceRange, const clang::MacroArgs *) override {
    if (unused_.empty()) return;
    const auto spelling = identifier(name);
    if (spelling == "__DATE__" || spelling == "__TIME__" || spelling == "__TIMESTAMP__")
      unused_.clear();
    else
      unused_.erase(spelling);
  }
  void Defined(const clang::Token &name, const clang::MacroDefinition &,
               clang::SourceRange) override { forget(name); }
  void Ifdef(clang::SourceLocation, const clang::Token &name, const clang::MacroDefinition &) override { forget(name); }
  void Ifndef(clang::SourceLocation, const clang::Token &name, const clang::MacroDefinition &) override { forget(name); }
  void Elifdef(clang::SourceLocation, const clang::Token &name, const clang::MacroDefinition &) override { forget(name); }
  void Elifndef(clang::SourceLocation, const clang::Token &name, const clang::MacroDefinition &) override { forget(name); }
  void moduleImport(clang::SourceLocation, clang::ModuleIdPath, const clang::Module *) override { unused_.clear(); }

  void PragmaDirective(clang::SourceLocation loc, clang::PragmaIntroducerKind kind) override {
    if (unused_.empty()) return;
    if (kind != clang::PIK_HashPragma || !keepPragma(loc)) unused_.clear();
  }

  void EndOfMainFile() override {
    if (emitter_.unusedDefines) {
      emitter_.unusedDefines->clear();
      return;
    }
    auto &names = emitter_.unusedDefines.emplace();
    for (const auto &entry : unused_)
      if (entry.second) names.push_back(entry.getKey().str());
    std::sort(names.begin(), names.end());
  }

private:
  static llvm::StringRef identifier(const clang::Token &token) {
    const auto *info = token.getIdentifierInfo();
    return info ? info->getName() : llvm::StringRef();
  }

  void forget(const clang::Token &name) {
    if (!unused_.empty()) unused_.erase(identifier(name));
  }

  bool keepPragma(clang::SourceLocation loc) {
    // Use raw physical tokens. An unsupported pragma can change macro state
    // without invoking MacroDefined or MacroUndefined.
    if (!loc.isFileID() || loc.isInvalid()) return false;
    const auto line = sm_.getSpellingLineNumber(loc);
    const auto file = sm_.getFileID(loc);
    const auto &lang = pp_.getLangOpts();
    auto next = [&](clang::Token &token) {
      const auto following = clang::Lexer::findNextToken(token.getLocation(), sm_, lang);
      if (!following || sm_.getFileID(following->getLocation()) != file ||
          sm_.getSpellingLineNumber(following->getLocation()) != line)
        return false;
      token = *following;
      return true;
    };
    auto spelling = [&](const clang::Token &token) { return clang::Lexer::getSpelling(token, sm_, lang); };
    clang::Token token;
    if (clang::Lexer::getRawToken(loc, token, sm_, lang)) return false;
    if (token.is(clang::tok::hash) && !next(token)) return false;
    if (spelling(token) != "pragma" || !next(token)) return false;
    const auto name = spelling(token);
    if (name == "once" || name == "pack" || name == "omp") return true;
    if (name == "GCC" || name == "clang") {
      if (!next(token)) return false;
      const auto directive = spelling(token);
      return directive == "diagnostic" || directive == "system_header" || directive == "visibility";
    }
    if (name != "push_macro" && name != "pop_macro") return false;
    if (!next(token) || token.isNot(clang::tok::l_paren) ||
        !next(token) || token.isNot(clang::tok::string_literal))
      return false;
    const auto literal = spelling(token);
    if (literal.size() < 3 || literal.front() != '"' || literal.back() != '"' ||
        !next(token) || token.isNot(clang::tok::r_paren))
      return false;
    const auto macro = llvm::StringRef(literal).drop_front().drop_back();
    if (!llvm::all_of(macro, [](char c) { return llvm::isAlnum(c) || c == '_'; })) return false;
    unused_.erase(macro);
    return true;
  }

  clang::Preprocessor &pp_;
  clang::SourceManager &sm_;
  Emitter &emitter_;
  llvm::StringMap<bool> unused_;
};

class Visitor : public clang::RecursiveASTVisitor<Visitor> {
public:
  Visitor(clang::ASTContext &context, Emitter &emitter) : context_(context), emitter_(emitter) {}
  // TraverseDecl is the common dispatch point for all FunctionDecl subclasses.
  bool TraverseDecl(clang::Decl *decl) {
    auto *function = llvm::dyn_cast_or_null<clang::FunctionDecl>(decl);
    if (function) functionStack_.push_back(function);
    const bool result = clang::RecursiveASTVisitor<Visitor>::TraverseDecl(decl);
    if (function) functionStack_.pop_back();
    return result;
  }
  bool shouldVisitTemplateInstantiations() const { return true; }
  bool TraverseLambdaExpr(clang::LambdaExpr *expr) {
    for (auto *init : expr->capture_inits()) if (init && !TraverseStmt(init)) return false;
    return TraverseDecl(expr->getCallOperator());
  }
  bool TraverseUnaryExprOrTypeTraitExpr(clang::UnaryExprOrTypeTraitExpr *) { return true; }
  bool TraverseCXXNoexceptExpr(clang::CXXNoexceptExpr *) { return true; }
  bool TraverseDecltypeTypeLoc(clang::DecltypeTypeLoc) { return true; }
  bool TraverseDecltypeType(clang::DecltypeType *) { return true; }
  bool VisitNamespaceDecl(clang::NamespaceDecl *decl) {
    if (FactProtocol == 4) emitter_.entity(decl, context_);
    return true;
  }
  bool VisitRecordDecl(clang::RecordDecl *decl) {
    if (FactProtocol == 4) emitter_.entity(decl, context_);
    return true;
  }
  bool VisitFieldDecl(clang::FieldDecl *decl) {
    if (FactProtocol == 4) emitter_.entity(decl, context_);
    return true;
  }
  bool VisitVarDecl(clang::VarDecl *decl) {
    if (FactProtocol == 4 && decl->isStaticDataMember()) emitter_.entity(decl, context_);
    return true;
  }
  bool VisitFunctionDecl(clang::FunctionDecl *decl) {
    auto &sm = context_.getSourceManager();
    const auto path = physicalPath(entityAnchor(decl->getLocation(), sm), sm);
    if (!allowedPath(path)) return true;
    emitter_.entity(decl, context_);
    return true;
  }
  bool VisitCallExpr(clang::CallExpr *call) {
    auto &sm = context_.getSourceManager();
    auto location = call->getExprLoc();
    if (FactProtocol == 4) {
      location = sm.getExpansionLoc(location);
      if (!hasPhysicalAnchor(location, sm)) return true;
    }
    if (!allowedPath(physicalPath(location, sm))) return true;
    if (!functionStack_.empty() &&
        (FactProtocol != 4 || !emitter_.entity(functionStack_.back(), context_).empty())) {
      if (const auto *target = call->getDirectCallee()) emitter_.entity(target, context_);
      emitter_.call(call, functionStack_.back(), context_);
    }
    return true;
  }
private:
  clang::ASTContext &context_;
  Emitter &emitter_;
  std::vector<const clang::FunctionDecl *> functionStack_;
};

class Consumer : public clang::ASTConsumer {
public:
  explicit Consumer(Emitter &emitter) : emitter_(emitter) {}
  void HandleTranslationUnit(clang::ASTContext &context) override {
    currentMangler.reset(context.createMangleContext());
    Visitor visitor(context, emitter_);
    visitor.TraverseDecl(context.getTranslationUnitDecl());
    currentMangler.reset();
  }
private:
  Emitter &emitter_;
};

class Action : public clang::ASTFrontendAction {
public:
  explicit Action(Emitter &emitter) : emitter_(emitter) {}
  std::unique_ptr<clang::ASTConsumer> CreateASTConsumer(clang::CompilerInstance &compiler, llvm::StringRef) override {
    if (FactProtocol == 4)
      compiler.getPreprocessor().addPPCallbacks(std::make_unique<IncludeFacts>(compiler, emitter_));
    return std::make_unique<Consumer>(emitter_);
  }
  void EndSourceFileAction() override {
    auto &sourceManager = getCompilerInstance().getSourceManager();
    for (auto it = sourceManager.fileinfo_begin(); it != sourceManager.fileinfo_end(); ++it) {
      const auto file = sourceManager.translateFile(it->first);
      if (file.isInvalid()) continue;
      bool invalid = false;
      const auto content = sourceManager.getBufferData(file, &invalid);
      if (invalid) continue;
      const auto path = canonicalPath(it->first.getName());
      emitter_.file(path, file, content);
    }
  }
private:
  Emitter &emitter_;
};

class Factory : public clang::tooling::FrontendActionFactory {
public:
  explicit Factory(Emitter &emitter) : emitter_(emitter) {}
  std::unique_ptr<clang::FrontendAction> create() override { return std::make_unique<Action>(emitter_); }
private:
  Emitter &emitter_;
};

class Diagnostics : public clang::DiagnosticConsumer {
public:
  bool failed = false;
  std::vector<std::string> records;
  void HandleDiagnostic(clang::DiagnosticsEngine::Level level, const clang::Diagnostic &info) override {
    clang::DiagnosticConsumer::HandleDiagnostic(level, info);
    llvm::SmallString<256> message;
    info.FormatDiagnostic(message);
    const bool error = level >= clang::DiagnosticsEngine::Error;
    failed |= error;
    const std::string severity = error ? "error" : level == clang::DiagnosticsEngine::Warning ? "warning" : "note";
    records.push_back("{\"level\":" + quoted(severity) + ",\"message\":" + quoted(message) + "}");
    llvm::errs() << severity << ": " << message << "\n";
  }
};

} // namespace

int main(int argc, const char **argv) {
  llvm::cl::HideUnrelatedOptions(Category);
  llvm::cl::ParseCommandLineOptions(argc, argv, "CodeWeave Clang source analyzer\n");
  if (FactProtocol < 2 || FactProtocol > 4) return 2;
  std::string error;
  auto database = clang::tooling::CompilationDatabase::loadFromDirectory(CompilationDatabasePath, error);
  if (!database) {
    llvm::errs() << "codeweave-analyzer: " << error << "\n";
    return 2;
  }
  std::ofstream output(OutputPath, std::ios::trunc);
  if (!output) {
    llvm::errs() << "codeweave-analyzer: cannot write output " << OutputPath << "\n";
    return 2;
  }
  // Internal component: only the public Python entry point authorizes inputs and
  // provides OS isolation. This executable must never be used on untrusted input.
  Emitter emitter(output);
  int result = 0;
  for (const auto &file : database->getAllFiles()) {
    emitter.beginUnit();
    if (FactProtocol == 4) {
      const auto commands = database->getCompileCommands(file);
      emitter.commandDefines = commands.size() == 1 ? explicitDefines(commands.front().CommandLine) :
                                                      std::vector<std::string>();
    }
    currentTU = canonicalPath(file);
    clang::tooling::ClangTool tool(*database, {file});
    Diagnostics diagnostics;
    tool.setDiagnosticConsumer(&diagnostics);
    Factory factory(emitter);
    const int unitResult = tool.run(&factory);
    const bool failed = unitResult != 0 || diagnostics.failed;
    result |= failed;
    output << "{\"schema\":" << FactProtocol << ",\"type\":\"unit\",\"tu\":" << quoted(currentTU)
           << ",\"clang_version\":" << quoted(CLANG_VERSION_STRING)
           << ",\"status\":" << quoted(failed ? "failed" : "complete") << ",\"diagnostics\":[";
    for (size_t i = 0; i < diagnostics.records.size(); ++i) {
      if (i) output << ",";
      output << diagnostics.records[i];
    }
    output << "]";
    if (FactProtocol == 4 && !failed && emitter.unusedDefines && !emitter.commandDefines.empty()) {
      output << ",\"unused_defines\":[";
      for (size_t i = 0; i < emitter.unusedDefines->size(); ++i) {
        if (i) output << ",";
        output << quoted((*emitter.unusedDefines)[i]);
      }
      output << "]";
    }
    output << "}\n";
  }
  output.flush();
  return output ? result : 2;
}
