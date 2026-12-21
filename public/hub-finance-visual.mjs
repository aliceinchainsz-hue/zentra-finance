// Presentation only: one persistent layer is moved between active items.
const lens = document.createElement('span');
lens.className = 'hub-rail-lens';
lens.setAttribute('aria-hidden','true');
const policy = matchMedia('(prefers-reduced-motion: reduce)');
let activeNav, previous, resize, flight, ownerObserver;
function geometry(nav, item) {
  const parent = nav.getBoundingClientRect(), target = item.getBoundingClientRect();
  return { x:target.left-parent.left+nav.scrollLeft-nav.clientLeft, y:target.top-parent.top+nav.scrollTop-nav.clientTop, w:target.width, h:target.height, viewport: innerWidth };
}
function keyframe({x,y,w,h}) {
  return {transform:'translate('+x+'px,'+y+'px)',width:w+'px',height:h+'px'};
}
function position(animate = false) {
  const item = activeNav?.querySelector('.nav-item[aria-current="page"]');
  if (!item) { lens.hidden = true; previous = undefined; return; }
  lens.hidden = false;
  const next = geometry(activeNav, item), from = previous;
  if (!from || from.x !== next.x || from.y !== next.y || from.w !== next.w || from.h !== next.h) {
    flight?.cancel();
    Object.assign(lens.style,keyframe(next));
    if (animate && from && from.viewport === next.viewport && !policy.matches && lens.animate) {
      flight = lens.animate([keyframe(from),keyframe(next)],{duration:335,easing:'cubic-bezier(.22,.75,.25,1)'});
    }
  }
  previous = next;
}
export function mountFinanceVisual(shell, page) {
  shell.dataset.hubScene = page === 'overview' ? 'room' : 'abstract';
  const nav = shell.querySelector('.sidebar nav');
  if (!nav) return;
  resize?.disconnect();
  activeNav = nav;
  // App shell replacement is presentation ownership, not an auth hook.
  // During synchronous navigation the new rail is mounted before this observer runs.
  if (!ownerObserver && typeof MutationObserver === 'function' && shell.parentNode) {
    ownerObserver = new MutationObserver(() => {
      if (activeNav && !activeNav.isConnected) clearFinanceVisual();
    });
    ownerObserver.observe(shell.parentNode,{childList:true});
  }
  nav.prepend(lens);
  nav.classList.add('hub-lens-ready');
  position(true);
  if (typeof ResizeObserver === 'function') {
    resize = new ResizeObserver(() => position());
    resize.observe(nav);
    for(const item of nav.querySelectorAll('.nav-item')) resize.observe(item);
  }
}
function clearFinanceVisual() {
  ownerObserver?.disconnect(); ownerObserver = undefined;
  resize?.disconnect(); flight?.cancel(); lens.remove();
  activeNav = undefined; previous = undefined;
}
policy.addEventListener?.('change',() => {if (policy.matches) flight?.cancel();});
