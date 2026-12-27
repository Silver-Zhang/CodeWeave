# 版本地图

地图直接读取 Git 提交。默认从功能树开始，展开分支查看类和函数，也可以按源码目录浏览。树枝表示归属。切到「关系图」再点连线查看调用位置。对比 A 和 B 时，点击「只看变化」可收起未变分支。网页与 Agent 查询同一份本地索引。

初次阅读可搜索程序入口（例如 `main`），点「被调者」看它把工作交给了哪些函数。反过来，选中一个函数点「调用者」能看到谁用到了它。即使多个功能共用同一函数，功能树也只为该符号保留一个主位置。调用箭头标明从哪个函数调用了哪个函数，实际执行顺序还需查阅源码或运行记录。

开启动效后，按住左键拖动关系图里的圆环时，所有直接相连的节点都会跟随，包括视野以外的节点。同一对文件之间有多条关系时，每个文件仍只移动一次。触屏上先点选圆环再拖动，直接滑动可平移画布。松手后圆环留在落点，位置只保留在当前地图中。刷新页面或在文件关系图的「布局」中选择「恢复默认」可以重新排布。

要单独移动一个节点，把鼠标停在圆环或名称上，按住 Ctrl 直接移动鼠标，松开 Ctrl 放下。不用按鼠标键。按 Esc 取消。也可以按住 Ctrl 用鼠标左键拖动，直到松开鼠标才放下。落点已被占用时，手上的圆环会停在附近的空位，其他圆环保持原位。

文件和功能关系图共用「布局 → 动态效果」。第一次打开时随系统的「减少动态效果」设置，之后优先使用当前浏览器保存的选择。关闭后显示「节点固定」，普通拖动和 Ctrl 都不能移动节点，仍可点击查看、在空白处平移和缩放。「恢复默认」只重置布局。

在「布局 → 大小差异」调节圆环大小与引用来源数的关系。0 时全部等大，50 保留默认比例，100 时高引用节点最突出。拖动滑杆可直接预览，松手后在当前浏览器保存。调整大小不会改变节点位置、缩放或连线关系。

## 两个提交的演示

按 [README](../README.md#开始使用) 准备环境，在仓库根目录运行 `./scripts/run_local.sh --atlas-demo`。打开终端打印的链接，搜索 `demo::choose`。比较两侧的出边，再打开调用位置，检查从 `alpha` 改为 `beta` 的源码。演示在临时目录生成两个自有提交，退出后要保留地图请使用下方的项目命令。

从「关系图」点「找程序入口」，有唯一且可核实的 `main` 时会在图中定位它。多个候选可按定义位置选择。点圆环看代码，点「调用者」或「被调者」在原图聚焦。手机上「收起证据」保留聚焦，「退出聚焦」恢复之前的视野。

## 项目建图

先准备可信的 Clang 18 分析器、头文件和编译数据库。演示启动器已在 `.build/analyzer/` 和 `frontend/dist/` 构建自有程序。请选择普通 Git 仓库或独立的裸镜像。读取时不检出提交，不使用项目的钩子、构建命令或暂存文件。

每个项目使用一个独立的私有目录。在其中保存 `atlas.json`，把示例中的路径替换为本机绝对路径。

```json
{
  "project": "42",
  "name": "Workshop",
  "repository": "/srv/mirrors/workshop.git",
  "project_root": "/build/workshop",
  "analyzer": "/opt/codeweave/.build/analyzer/codeweave-analyzer",
  "resource_dir": "/usr/lib/llvm-18/lib/clang/18",
  "source_roots": ["src", "include"],
  "profiles": {
    "serial": "/srv/recipes/{sha}/serial/compile_commands.json",
    "parallel": {
      "compilation_database": "/srv/recipes/{sha}/parallel/compile_commands.json",
      "toolchain_roots": ["/opt/sdk/parallel/include"]
    }
  },
  "modules": {
    "Geometry": ["src/mesh/*", "lab::Shape*"],
    "Input": ["src/io/*"],
    "Other": ["*"]
  }
}
```

- `project_root` 是编译记录中原检出目录的路径前缀，可按配置覆盖。分析时将其映射到固定提交的源文件。`source_roots` 默认包括整个提交，建议只选所需目录，避开子模块、符号链接和 LFS 指针。
- `profiles` 中每个名字代表一套真实的编译条件。`{sha}` 会展开为完整提交号。可指向单个文件或包含它的目录。使用 `arguments` 数组，含 `directory` 与 `file`，每个源文件在一套配置中对应一条命令。互斥功能分别提供配置。没有编译记录的功能不会自动出现。
- `dependency_roots` 和 `toolchain_roots` 分别声明需要封存的项目外依赖和工具链头文件根，可按配置覆盖。只提供可信且必要的目录。可选 `revision_defines` 是只标识版本的宏名数组。编译参数仍参与构建缓存校验，比较配置时可略去这些版本戳。不要把特性开关当作版本戳。
- `modules` 可选。以路径或限定名匹配通配模式，局部定义也参与所在函数的限定名匹配。优先采用更具体的规则。分组只影响导航，关系仍取自原生分析结果。

```bash
# 在 CodeWeave 根目录启动已安装的 Python 环境
source .venv/bin/activate
umask 077
STATE=/srv/maps/workshop
DB="$STATE/atlas.sqlite3"
codeweave atlas build --config "$STATE/atlas.json" --database "$DB" \
  --revision main --revision v1.0 --jobs 2
codeweave atlas query --database "$DB" --request '{"op":"versions"}'
codeweave serve --atlas "$DB" --frontend frontend/dist
```

浏览 `http://127.0.0.1:8000/?atlas=1`。用 `&b=<完整提交号>` 固定目标，需要时再加 `&a=<完整提交号>`。单提交比较选择第一父提交，只有根提交可以用 `a=empty`。缺版本时先建图，不能用当前分支替代。数据库含源码片段、路径和版本元数据，应与项目源码采用相同的访问控制。

在链接后追加 `&layout=graph` 可直接打开文件关系图。一个圆环对应一个已收录的文件，指向它的不同来源越多，圆环越大。关联密集的文件聚在一起，远近只帮助阅读。初始隐藏连线，悬停或选择圆环可查看相关连线，也可切到「全部连线」。搜索文件名或路径可在原图定位，重名文件按路径区分。

文件全图有至少 80 个节点且存在关系时，点左下角的「布局」。调小「簇间距」让各簇靠近，调高「聚合度」让文件更靠拢所属簇的中心，调高「节点间距」让相邻圆环留出更多空隙。松开滑杆或按键后重排，设置保留在当前浏览器，可一键恢复默认。布局只改变坐标，分组、调用证据和版本差异保持不变。

「变化影响」在当前画布标出静态影响路径。关系图的橙线表示直接影响，蓝线表示间接影响。树状图保留分支位置，用橙色标记起点，蓝色实线和虚线区分直接与间接影响。切换 A、叠加、B 可分别核对两版。跨版本或跨配置的片段不会拼成同一条路径。

要直接进入某一层源码关系图，追加 `&layout=graph&view=source&focus=<节点ID>`。节点 ID 取自同一项目、版本与视图的查询结果。

## 增量与同步

```bash
# 收录自 OLD 以来新可达的提交，不含 OLD 已能到达的祖先
codeweave atlas build --database "$DB" --config "$STATE/atlas.json" \
  --revision "$NEW" --after "$OLD"
# 对镜像里可用的历史按拓扑顺序回填
codeweave atlas build --database "$DB" --config "$STATE/atlas.json" \
  --revision main --history
```

工具链、编译命令、项目路径清单和编译单元读取过的文件摘要都相符时，可复用已有分析。对于显式列入 `revision_defines` 的单次常量定义，只有 Clang 确认所有这些宏都未使用时，才允许复用仅版本戳不同的结果。更换 SDK、修改公共头或增加可能遮蔽旧头的路径都可能触发大范围重新分析。第一次建图与历史回填应分批进行。浅镜像只能分析已获得的对象。

索引完成后查看 JSON 中的 `published`、各配置的 `done/total`、`reused` 和 `errors`。某个文件失败时其他成功文件仍能查询。新提交允许发布部分地图，重建同一提交默认保留已有的成功分析范围。批次中某版证据不匹配时，该版报告 `published=false` 和 `reason`，后续提交继续处理。返回码 1 表示至少一版未发布或至少一套配置不完整。查询旧版不会触发编译。

[GitLab 同步示例](../examples/atlas/gitlab-ci.yml) 适用于有独立受信任执行环境的项目。执行前由外部同步镜像和编译记录，设置私有 `CODEWEAVE_HOME`，在执行器 Python 环境安装包。按项目串行写入，推送取新增提交，合并请求使用差异基线和真实源提交，手动任务可回填。示例保留私有日志，允许失败，不处理 fork，也不向普通项目作业开放镜像和数据库。把模板置于受控流水线，勿在能任意修改脚本的作业中授予这些资源。

## HTTP

只读 `GET /api/atlas` 和 `codeweave atlas query --request '<JSON>'` 接受相同的平坦参数。先查 `op=versions`，其余请求提供 `b`。可选 `a` 启用比较，`profile` 限制为一套配置，`view=source` 按目录分层。保留返回的 ID 和完整 SHA，不能靠显示名称区分重载。

用 `view=files` 且省略 `focus` 可查询全项目的文件层。文件以仓库相对路径区分，包含已收录的孤立文件。关系按文件聚合，可以跨目录。用 `overview` 浏览文件，用 `diff` 查看变化。展开文件时传它的 ID 作为 `focus`。查询文件关系的位置时，`sites` 接受 `view=source` 或 `view=files`。

同一符号可以随版本或编译配置出现在不同文件。文件之间的关系按各侧、各配置中实际出现的位置分别统计。图中省略文件内部的自环，仍可用 `sites` 查询文件内部的调用点。

| op | 额外参数 | 用途 |
| --- | --- | --- |
| versions | q 或 b，可选 | 按引用、标题或提交号检索，查看配置、父提交与覆盖状态 |
| overview | focus、changes=1、edges=0 可选 | 列出当前层的节点、边与路径。树状浏览用 `edges=0` 省去连线 |
| diff | a，focus、edges=0 可选 | 只列出发生变化或无法确定的子项 |
| locate | q，view 可选 | 搜索符号、限定名、签名或文件。exact_total 为全结果中名称严格等于 q 的数量。指定 view 时附各节点的祖先路径 trail |
| neighbors | focus，direction=in/out/both，view 可选 | 查看与中心相连的节点和定义证据。指定 view 时，各节点提供从外到内的祖先路径 `trail`，便于在树上定位 |
| sites | focus、target，kind 可选 | 对应版本、配置和实际关系位置。分组边要沿用当前 view |
| source | path、line | 读取该 SHA 中已收录的文件，行号从 1 开始，最多上下各 20 行、共 32 KiB |
| paths | focus、target | B 中至少有一个相同配置支持的最短静态调用链 |
| impact | focus 或 a，depth 可选 | 从 B 的指定符号或两版变化节点反向追踪可能波及的代码 |

分页使用 `limit` 和 `offset`，默认 60、最多 150 项。以 `more` 和实际返回行数翻页。相邻节点的后续页重列中心，计算步长时减去这一行。密集图有独立的边预算。遇到 `edges_truncated` 时缩小范围或改查具体节点。取源码时按位置的 `side` 传相应提交作为 `b`，可用 `sha256` 核对源文件。

交互式关系图可在 `overview`、`diff`、`neighbors`、`paths` 和 `impact` 请求中指定 `edges=map`。服务先计算整层关系，再分批传输节点和边。保留相同的查询条件，按 `next_offset` 取下一批，直到 `more=false`。即使当前批次的 `nodes` 为空，也可能还有边。各批次的 `snapshots` 必须相同，索引改变时重新读取整层。Agent 保持按需查询。

仅在 `edges=map` 中，节点或边的 `profiles` 值为 `null` 表示复用该批次的 `common_profiles`。显式数组（包括空数组）按原值使用。

## Agent

```bash
python -m pip install -e './backend[mcp]'
codeweave atlas mcp --database "$DB"
```

在本地 MCP 客户端以 stdio 方式启动上面的命令，使用 `code_map`。已知入口时直接读对应版本的代码。需要找入口时，先固定提交号，用 `locate` 查少量候选（如 `limit=2`），按路径、签名和行号核对源码。需要追踪调用时再查 `neighbors` 或 `sites`。结果不全时不要据此排除其他入口。

工具默认 8 项，最多 12 项。`diff` 只返回变动或未确定的关系。传入 `edges` 时用字符串 `"0"`。`next_offset` 可直接传给下一页的 `offset`。`brief` 表示大结果已压缩，可用 `versions(b)`、`profile` 和 `sites` 补查配置或具体证据。

## 证据边界

- 为避免同一提交反复建图产生时间差异，版本地图统一按 Unix 纪元展开 `__DATE__`、`__TIME__` 和 `__TIMESTAMP__`。Git 提交时间保持原值。
- 宏调用以实际展开位置为证据。若词元来自编译器临时缓冲区，协议 4 允许缺少物理拼写锚点。
- 静态调用边反映编译时解析的目标。虚调保留其静态目标，不预测运行时实现。间接调用、项目外目标和无法证实的连接保留计数。找不到静态路径不能证明运行时不可达。
- 比较时保留各配置的变化。仅行号漂移不会产生调用重构。文件摘要可以显示注释和未启用分支的文本变化，函数证据以选中的编译定义为主。编译器指纹不能证明语义完全等价。重命名缺少对应证据时可能显示为增删。
- 同位置、同拼写但有多个编译器指纹时标出 `context_variants`，可查看不同翻译单元的来源。存在歧义时不通过该节点拼接路径。`partial`、`warnings` 与 `unknown` 应一起阅读。
- 可选 `coverage` 指向 `{sha}` 对应的 JSON 文件，包含 `sha` 和 `tests`。每条测试记录给出 `name`、`profile`、`path`、完整文件 `sha256` 和已覆盖的 `lines` 数组。只按收录版本、配置、文件摘要和定义行范围关联。未提供或缺失的报告无法判断哪些测试会受影响。
