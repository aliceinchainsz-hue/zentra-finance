// Diagnostic instrumentation only. Original native functions receive exactly
// the same receiver/arguments; observers do not scroll, focus or change the DOM.
export async function installMobileObserver(page) {
  await page.addInitScript(() => {
    const trace=[];
    globalThis.__financeMobileTrace=trace;
    const record=(type,extra={})=>{
      if(trace.length>=4096)return;
      trace.push({type,atPerformanceMs:performance.now(),scrollY,innerWidth,
        activeElementId:document.activeElement?.id??null,activeElementTestId:document.activeElement?.dataset.testid??null,
        ...extra});
    };
    const navigationKeys=new Set(['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','PageUp','PageDown','Home','End']);
    for(const type of ['scroll','resize','focusin','keydown','pointerdown','wheel','touchstart'])addEventListener(type,event=>record(type,{
      targetId:event.target?.id??null,targetTestId:event.target?.dataset?.testid??null,isTrusted:event.isTrusted,
      ...(type==='keydown'?{key:navigationKeys.has(event.key)?event.key:'other'}:{}),
      ...(type==='pointerdown'?{pointerType:event.pointerType??null}:{}),
      ...(type==='wheel'?{deltaX:event.deltaX,deltaY:event.deltaY}:{}),
    }),{passive:true});
    const nativeFocus=HTMLElement.prototype.focus;
    HTMLElement.prototype.focus=function(...args) {
      const options=args[0];
      const extra={targetId:this.id??null,targetTestId:this.dataset?.testid??null,preventScroll:typeof options==='object'&&options!==null?options.preventScroll??null:null};
      record('focus-call-before',extra);
      const result=Reflect.apply(nativeFocus,this,args);
      record('focus-call-after',extra);
      return result;
    };
    const nativeScrollTo=globalThis.scrollTo;
    globalThis.scrollTo=function(...args) {
      const extra={x:typeof args[0]==='number'?args[0]:null,y:typeof args[1]==='number'?args[1]:null};
      record('scrollTo-call-before',extra);
      const result=Reflect.apply(nativeScrollTo,this,args);
      record('scrollTo-call-after',extra);
      return result;
    };
  });
}

export async function readMobileObserver(page) {
  return page.evaluate(()=>globalThis.__financeMobileTrace??[]);
}
