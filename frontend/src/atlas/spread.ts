import { useLayoutEffect, type RefObject } from 'react';

type Item = { el: HTMLElement; w: number; h: number; x: number; y: number; corner?: number; lane?: number };
function measure(el: HTMLElement): Item {
  return { el, w: el.offsetWidth, h: el.offsetHeight, x: 0, y: 0 };
}
function children(owner: HTMLElement) {
  return Array.from(owner.querySelectorAll<HTMLElement>(':scope > ul > li, :scope > .call-branch'),
    li => measure(li.querySelector<HTMLElement>(':scope > .twig') || li));
}

// Mirror two straight trees around the root. Only long nested lists wrap.
function arrange(sheet: HTMLElement, width: number, height: number) {
  const root = measure(sheet.querySelector('.tree-root')!);
  const items = [root], lines: string[] = [];
  const first = children(sheet);
  for (const dir of [1, -1]) {
    let level = [root];
    while (level.length) {
      const next: Item[] = [];
      const edge = Math.max(...level.map(n => dir*n.x + n.w/2));
      // Mirror sibling pairs without reversing the DOM or keyboard order.
      const groups = level.map(owner => {
        const top = owner === root;
        const entries = top ? first.filter((_,i) => (i%2 ? -1 : 1) === dir)
          : owner.el.matches('.twig[data-open=true]') ? children(owner.el.parentElement!) : [];
        // Keep file indices in the same columns as more pages arrive.
        const total = Number(entries[0]?.el.parentElement?.dataset.total);
        const count = total ? total + 2 : entries.length; // progress and continuation
        const cols = top ? 1 : Math.max(1, Math.ceil(Math.sqrt(count / 12)));
        const rows = Math.min(entries.length, Math.ceil(count / cols));
        // Reserve a second line for paged filenames. Taller names grow only their own row.
        const heights: number[] = Array.from({length: rows}, () => total ? 54 : 38);
        entries.forEach(({h},i) => { heights[i%rows] = Math.max(heights[i%rows], h+4); });
        const h = heights.reduce((a,b)=>a+b,0);
        const y = owner.y - (top ? h/2 : entries[0]?.el.matches('.call-branch') ? 18 : Math.min(h/2, 240));
        return {owner, entries, rows, heights, h, y};
      }).filter(g=>g.entries.length).sort((a,b)=>a.y-b.y);
      let bottom = -Infinity;
      for (const {owner,entries,rows,heights,h,y} of groups) {
        const top = Math.max(y,bottom+24);
        bottom = top+h;
        const start = owner.x + dir*owner.w/2;
        let left = edge + 42;
        for (let i=0; i<entries.length; i+=rows) {
          const block = entries.slice(i,i+rows);
          const col = Math.max(...block.map(n=>n.w));
          const rail = dir*(left-16);
          let cursor = top;
          for (const [j,node] of block.entries()) {
            // Align the left edges too, so ancestor guides run outside shorter labels.
            if (dir < 0 && node.el.matches('.twig')) {
              node.w = col;
              node.el.style.setProperty('--west-col', col+'px');
            }
            node.x = dir*(left+node.w/2);
            node.y = cursor+heights[j]/2;
            cursor+=heights[j];
            // Leave inner columns through the gap below the text.
            if (i+rows<entries.length) {
              node.corner = dir*(left+col+8);
              node.lane = cursor;
            }
            lines.push(`M${rail} ${node.y}H${dir*(left-3)}`);
            next.push(node);
          }
          const join = i ? top-8 : owner.y;
          lines.push(`M${rail} ${Math.min(join,block[0].y)}V${Math.max(join,block.at(-1)!.y)}`);
          if (i) lines.push(`M${dir*(edge+26)} ${block[0].y}V${join}H${rail}`);
          else if (owner.corner != null) {
            lines.push(`M${start} ${owner.y}H${owner.corner}V${owner.lane}H${rail}V${owner.y}`);
          } else lines.push(`M${start} ${owner.y}H${rail}`);
          left += col+34;
        }
      }
      level = next;
      items.push(...level);
    }
  }
  const x = Math.max(width/2,...items.map(n=>Math.ceil(n.w/2-n.x+24)));
  const y = Math.max(height/2,...items.map(n=>Math.ceil(n.h/2-n.y+26)));
  const w = Math.ceil(x+Math.max(width/2,...items.map(n=>n.x+n.w/2+24)));
  const h = Math.ceil(y+Math.max(height/2,...items.map(n=>n.y+n.h/2+26)));
  sheet.style.setProperty('--sw',w+'px');
  sheet.style.setProperty('--sh',h+'px');
  for (const n of items) {
    n.el.style.setProperty('--tx',x+n.x-n.w/2+'px');
    n.el.style.setProperty('--ty',y+n.y-n.h/2+'px');
    n.el.classList.toggle('west',n.x<0);
  }
  const path=sheet.querySelector('.spread-lines path')!;
  path.setAttribute('d', lines.join(''));
  path.setAttribute('transform',`translate(${x} ${y})`);
  return {x,y};
}

export function useSpread(holder: RefObject<HTMLDivElement | null>, located: boolean) {
  useLayoutEffect(()=>{
    if (located) return;
    const box=holder.current!, sheet=box.querySelector<HTMLElement>('.tree-sheet')!;
    let center: {x:number;y:number}|undefined;
    const stage=box.closest('.stage')!;
    let pending: HTMLElement | null = null;
    let expanded: HTMLElement | undefined;
    let origin: { row: HTMLElement; rect: DOMRect } | undefined;
    function update() {
      const w=stage.clientWidth, h=stage.clientHeight;
      sheet.classList.toggle('spread',w>760);
      if (w<=760) {center=undefined; origin=undefined; expanded=undefined; pending=null; return}
      const card=sheet.querySelector<HTMLElement>('.call-branch');
      // A parent may finish paging while the user reads an expanded child.
      const anchor=card ?? (expanded?.isConnected ? expanded : null);
      const previous=anchor?.style.getPropertyValue('--tx') && anchor.getBoundingClientRect();
      const z=Number(box.style.getPropertyValue('--tree-zoom'))||1;
      const {scrollLeft,scrollTop}=box;
      if (card && pending?.querySelector('.call-trigger[aria-expanded=true]'))
        origin={row:pending,rect:pending.getBoundingClientRect()};
      const pos=arrange(sheet,w,h);
      const offX=pos.x-(center?.x??w/2), offY=pos.y-(center?.y??h/2);
      // A left-hand card or an appended column changes the sheet origin.
      // Restore the trigger in viewport coordinates after the layout settles.
      if (!card && origin?.row.isConnected) {
        const current=origin.row.getBoundingClientRect();
        box.scrollBy(current.left-origin.rect.left,current.top-origin.rect.top);
      } else if (previous && anchor && !pending) {
        const current=anchor.getBoundingClientRect();
        box.scrollBy(current.left-previous.left,current.top-previous.top);
      } else if (offX || offY) box.scrollTo(scrollLeft+offX*z,scrollTop+offY*z);
      if (!card) origin=undefined;
      center=pos;
      if (!pending?.isConnected) return;
      const branch=pending.parentElement!;
      const target=branch.querySelector<HTMLElement>(':scope > .call-branch, :scope > ul > li > .twig');
      const closing=pending.dataset.open!=='true';
      if (!target && !closing) return;
      if (target?.classList.contains('twig')) expanded=target;
      const r=(target || pending).getBoundingClientRect(), b=box.getBoundingClientRect();
      // Zoom enables extra pan space. Do not strand a collapsed tree beyond the viewport.
      if (closing && z <= 1 && !sheet.querySelector('.twig[data-open=true]')) {
        const root=sheet.querySelector('.tree-root')!.getBoundingClientRect();
        if (root.left < b.left || root.right > b.right || root.top < b.top || root.bottom > b.bottom) {
          box.scrollBy(root.left+root.width/2-b.left-b.width/2,root.top+root.height/2-b.top-b.height/2);
          pending=null;
          return;
        }
      }
      const west=pending.classList.contains('west');
      const multiple=branch.querySelectorAll(':scope > ul > li').length>12;
      const pad=multiple ? Math.min(w*.49,540) : 0;
      const right=r.right-b.right+18+(west?0:pad), left=r.left-b.left-18-(west?pad:0);
      // Reserve room for the first results even while the card only contains a heading.
      const reveal=card && target===card ? Math.min(260,b.height/2) : Math.min(r.height,165);
      const top=r.top-b.top-20, bottom=r.top+reveal-b.bottom+20;
      const dx=Math.max(0,right)+Math.min(0,left),dy=Math.max(0,bottom)+Math.min(0,top);
      if(dx||dy) box.scrollBy({left:dx,top:dy,behavior:!multiple || matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
      pending=null;
    }
    function clicked(e:Event){
      const button=(e.target as Element).closest('.twig button[aria-expanded]');
      pending=button?.closest<HTMLElement>('.twig')??null;
    }
    box.addEventListener('click',clicked,true);
    // Ignore selection, impact marks and the SVG's own redraws.
    const mutations=new MutationObserver(records=>{
      if(records.some(r=>!(r.target as Element).closest('.call-arrows,.spread-lines'))) update();
    });
    mutations.observe(sheet,{subtree:true,childList:true,attributeFilter:['open','hidden']});
    const resize=new ResizeObserver(update);
    resize.observe(stage);
    update();
    return ()=>{resize.disconnect();mutations.disconnect();box.removeEventListener('click',clicked,true)};
  },[holder,located]);
}
