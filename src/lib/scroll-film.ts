/**
 * scroll-film.ts
 * ============================================================================
 * 框架无关(framework-agnostic)的 canvas 图片序列滚动擦除(scroll-scrubbing)引擎。
 * 复刻苹果产品页那种"滚动驱动视频帧"的效果,但不使用 <video> 元素做 scrubbing:
 * <video>.currentTime 的 seek 在 Safari/移动端上有明显的丢帧和延迟,精度不可控,
 * 逐帧 canvas 绘制是业界公认更稳的做法(Apple 官网本身就是这么做的)。
 *
 * 依赖: gsap 与 gsap/ScrollTrigger (仅用于获取"滚动进度 0..1",不用它的 tween)。
 * 本文件不依赖任何 UI 框架,可以被 Astro / React / Vue 的宿主组件直接调用。
 *
 * -----------------------------------------------------------------------------
 * 用法示例(在 Astro 组件的 <script> 中,client:load 之后执行):
 *
 *   import { initScrollFilm } from './scroll-film';
 *
 *   const canvas = document.querySelector<HTMLCanvasElement>('#hero-canvas')!;
 *   const trigger = document.querySelector<HTMLElement>('#hero-scroll-track')!;
 *
 *   const instance = initScrollFilm({
 *     canvas,
 *     triggerElement: trigger,
 *     // frameUrl 由调用方负责拼出真实文件名(零填充等约定在这里落地)。
 *     frameUrl: (tier, frameIndex) => {
 *       const padded = String(frameIndex).padStart(4, '0');
 *       return `/hero-frames/${tier}/frame-${padded}.webp`;
 *     },
 *     desktopFrameCount: 110,
 *     mobileFrameCount: 70,
 *   });
 *
 *   // 页面卸载 / 组件卸载时务必调用,否则残留的 scroll 监听会让用户以为"Safari
 *   // 又重新加载了我的标签页"(后台标签内存压力过大时 iOS Safari 会直接杀掉页面)。
 *   window.addEventListener('pagehide', () => instance.destroy(), { once: true });
 *
 * =============================================================================
 */

import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';

// -----------------------------------------------------------------------------
// SSR 安全:Astro 组件的顶层脚本在构建期会先跑一遍 SSR(server-side render)。
// 这个模块本身在 client:load 场景下只会在浏览器执行,但我们仍然把
// "触碰 window / document" 的代码全部放进函数体内、且在函数入口做 guard,
// 不在 import 时的模块顶层执行任何浏览器专属副作用。这样即使有人在 SSR
// 上下文里意外 import 了这个文件,也不会抛 "window is not defined"。
// gsap.registerPlugin 本身对 SSR 是安全的(GSAP 内部会自动降级为 no-op),
// 但我们仍然把它放在有 window guard 保护的位置,不完全信任第三方库的实现细节。
// -----------------------------------------------------------------------------
const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

if (isBrowser) {
  gsap.registerPlugin(ScrollTrigger);
}

export type FrameTier = 'desktop' | 'mobile';

export interface ScrollFilmConfig {
  /** 用来绘制帧图片的 canvas 元素。 */
  canvas: HTMLCanvasElement;
  /**
   * 滚动进度的丈量对象:通常是一个高度较大的包裹 section,
   * canvas 用 CSS position:sticky 吸附在里面。
   * 进度 0 = 该元素顶部到达视口顶部;进度 1 = 该元素底部到达视口底部。
   */
  triggerElement: HTMLElement;
  /**
   * 根据 tier(desktop/mobile)与帧序号,拼出该帧图片的 URL。
   * 零填充、目录结构等约定完全交给调用方决定,本模块不假设文件命名规则。
   */
  frameUrl: (tier: FrameTier, frameIndex: number) => string;
  /** 桌面档总帧数,约 110 帧对应 ~1280px 宽的图。默认 110。 */
  desktopFrameCount?: number;
  /** 移动档总帧数,约 70 帧对应 ~640px 宽的图。默认 70。 */
  mobileFrameCount?: number;
  /**
   * 用于区分 desktop / mobile 两档的 matchMedia 查询字符串。
   * 故意使用 matchMedia(视口宽度)而不是 navigator.connection(网络状况):
   * navigator.connection 在 Safari(桌面和 iOS)上完全不存在,如果拿它做分档
   * 依据,Safari 用户会直接落到某个默认分支,行为不可预测。视口宽度是所有
   * 浏览器都有、且不会运行时消失的信号。
   */
  desktopBreakpoint?: string;
  /**
   * 是否让 ScrollTrigger 接管 pin(sticky 定位)。
   * 默认 false:推荐让宿主组件用 CSS position:sticky 实现吸附,
   * 避免和页面里其他 ScrollTrigger pin 互相打架、以及 GSAP pin 在
   * 部分移动浏览器上引入的 reflow 抖动。如确实需要 GSAP 接管,传 true。
   */
  pin?: boolean;
  /** 每次分档切换 / 初始化完成时的回调,便于宿主组件同步 UI 状态。可选。 */
  onFrameTierChange?: (tier: FrameTier) => void;
  /** 用于 prefers-reduced-motion: reduce 判断的 matchMedia 查询,默认标准值,一般不需要覆盖。 */
  reducedMotionQuery?: string;
}

export interface ScrollFilmInstance {
  /** 彻底销毁:清理本实例创建的一切副作用。可安全多次调用。 */
  destroy: () => void;
}

// requestIdleCallback 在 Safari(桌面和 iOS)上都不存在,必须有 setTimeout 兜底。
// 用 unknown 强转是因为 lib.dom.d.ts 里 requestIdleCallback 的类型在部分 TS
// 配置下不可用,这里手写一个最小类型集,避免引入 @types/requestidlecallback。
type IdleDeadline = { didTimeout: boolean; timeRemaining: () => number };
type IdleCallback = (deadline: IdleDeadline) => void;

function ric(cb: IdleCallback): number {
  const w = window as unknown as {
    requestIdleCallback?: (cb: IdleCallback, opts?: { timeout: number }) => number;
  };
  if (typeof w.requestIdleCallback === 'function') {
    return w.requestIdleCallback(cb, { timeout: 500 });
  }
  // 退化实现:没有空闲回调 API 时,用一个短延时模拟"稍后有空"。
  // timeRemaining 恒定返回一个保守值,让调用方每次只处理少量帧。
  return window.setTimeout(() => cb({ didTimeout: true, timeRemaining: () => 8 }), 32) as unknown as number;
}

function cic(handle: number): void {
  const w = window as unknown as { cancelIdleCallback?: (handle: number) => void };
  if (typeof w.cancelIdleCallback === 'function') {
    w.cancelIdleCallback(handle);
  } else {
    window.clearTimeout(handle);
  }
}

/**
 * 把一张已加载完成的图片以 CSS background-size: cover 的方式画进 canvas。
 * 保证图片铺满画布且不变形,多余部分居中裁切,这样帧图片和容器的宽高比
 * 不必完全一致(不同设备 viewport 比例各异,帧序列不可能对每种比例单独出片)。
 */
function drawCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  cssWidth: number,
  cssHeight: number,
): void {
  const imgRatio = img.naturalWidth / img.naturalHeight;
  const boxRatio = cssWidth / cssHeight;

  let drawWidth: number;
  let drawHeight: number;

  if (imgRatio > boxRatio) {
    // 图片比容器"更宽":以高度为准,两侧裁切。
    drawHeight = cssHeight;
    drawWidth = drawHeight * imgRatio;
  } else {
    // 图片比容器"更高/更窄":以宽度为准,上下裁切。
    drawWidth = cssWidth;
    drawHeight = drawWidth / imgRatio;
  }

  const offsetX = (cssWidth - drawWidth) / 2;
  const offsetY = (cssHeight - drawHeight) / 2;

  ctx.clearRect(0, 0, cssWidth, cssHeight);
  ctx.drawImage(img, offsetX, offsetY, drawWidth, drawHeight);
}

export function initScrollFilm(config: ScrollFilmConfig): ScrollFilmInstance {
  // ---------------------------------------------------------------------
  // SSR / 非浏览器环境守卫。返回一个"什么都不做"的空实例,
  // 保证调用方(比如 Astro 组件顶层脚本)在任何环境下调用都不会抛异常。
  // ---------------------------------------------------------------------
  if (!isBrowser) {
    return { destroy: () => {} };
  }

  const {
    canvas,
    triggerElement,
    frameUrl,
    desktopFrameCount = 110,
    mobileFrameCount = 70,
    desktopBreakpoint = '(min-width: 1024px)',
    pin = false,
    onFrameTierChange,
    reducedMotionQuery = '(prefers-reduced-motion: reduce)',
  } = config;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    // 极端环境(比如某些无头测试环境)拿不到 2d context 时优雅退出,
    // 不让整个页面因为一个装饰性组件崩掉。
    return { destroy: () => {} };
  }

  // =====================================================================
  // 顶层、贯穿整个实例生命周期的状态
  // =====================================================================

  /** 本实例创建的所有 ScrollTrigger,destroy 时只清理这些,不影响页面其他动画。 */
  const ownTriggers = new Set<ScrollTrigger>();

  /** 当前分档(desktop/mobile),由 matchMedia 决定,可能在运行时切换。 */
  let currentTier: FrameTier = window.matchMedia(desktopBreakpoint).matches ? 'desktop' : 'mobile';

  /** 当前分档对应的总帧数。 */
  let currentFrameCount = currentTier === 'desktop' ? desktopFrameCount : mobileFrameCount;

  /** 已成功加载的图片缓存,key 是帧序号。 */
  let frameCache = new Map<number, HTMLImageElement>();

  /** 正在加载中的 Image 对象,destroy / 分档切换时需要主动中断。 */
  let inFlightImages = new Map<number, HTMLImageElement>();

  /** 最近一次成功绘制的帧序号,用于"保持上一帧"策略。 */
  let lastDrawnFrameIndex = -1;

  /** 最近一次成功绘制的图片引用,resize 时用它重绘,不必等新帧加载。 */
  let lastDrawnImage: HTMLImageElement | null = null;

  /** 目标帧序号(由滚动进度算出),可能领先于实际已加载的帧。 */
  let targetFrameIndex = 0;

  /** 是否已经调度了一次 rAF 绘制,避免同一帧内被多次调度。 */
  let drawScheduled = false;

  /** 当前挂起的 rAF 句柄,destroy 时取消。 */
  let rafHandle = 0;

  /** 当前挂起的 idle callback 句柄集合,destroy / 分档切换时逐一取消。 */
  const pendingIdleHandles = new Set<number>();

  /** resize 防抖用的 timeout 句柄。 */
  let resizeTimeout = 0;

  /** reduce-motion 是否生效。 */
  let reducedMotion = window.matchMedia(reducedMotionQuery).matches;

  /** 整个实例是否已经被 destroy,防止 destroy 之后异步回调继续写状态。 */
  let destroyed = false;

  // =====================================================================
  // Canvas 尺寸 / DPR 处理
  // =====================================================================

  function fitCanvas(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(1, Math.round(rect.width));
    const cssHeight = Math.max(1, Math.round(rect.height));

    const targetWidth = Math.round(cssWidth * dpr);
    const targetHeight = Math.round(cssHeight * dpr);

    // 只在真正变化时才 resize backing store:每次都重设 canvas.width 会
    // 隐式清空画布内容,没必要在无变化时也触发。
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }

    // 用 CSS 像素为单位作画,再整体按 dpr 缩放,这样绘制逻辑不用关心 dpr。
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);

    // resize 之后立即用"上一次成功绘制的帧"重绘,不必等待新帧加载完成,
    // 避免 resize 瞬间画布短暂发白/发黑。
    if (lastDrawnImage) {
      drawCover(ctx!, lastDrawnImage, cssWidth, cssHeight);
    }
  }

  function onResize(): void {
    window.clearTimeout(resizeTimeout);
    // 防抖:resize 事件在拖拽窗口边框时可能每秒触发几十次,
    // 没必要每次都重新计算 backing store 尺寸。
    resizeTimeout = window.setTimeout(() => {
      if (destroyed) return;
      fitCanvas();
      // resize 也可能跨越了 desktop/mobile 断点(比如用户旋转设备、
      // 或者在桌面上把窗口拖到很窄),交给 checkTierBoundary 统一处理。
      checkTierBoundary();
    }, 150);
  }

  // =====================================================================
  // 绘制:所有绘制都必须走 requestAnimationFrame,绝不在 scroll/resize
  // 事件回调里同步调用 ctx.drawImage。理由:
  // 1) scroll 事件在触控滚动时可以每秒触发上百次,远超屏幕刷新率;
  // 2) 同步绘制会和浏览器自己的合成/布局阶段抢时间片,导致掉帧、卡顿;
  // 3) rAF 天然把同一帧内的多次状态更新合并成一次绘制(coalescing)。
  // =====================================================================

  function scheduleDraw(): void {
    if (drawScheduled || destroyed) return;
    drawScheduled = true;
    rafHandle = window.requestAnimationFrame(performDraw);
  }

  function performDraw(): void {
    drawScheduled = false;
    if (destroyed) return;

    const frame = frameCache.get(targetFrameIndex);
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(1, rect.width);
    const cssHeight = Math.max(1, rect.height);

    if (frame) {
      drawCover(ctx!, frame, cssWidth, cssHeight);
      lastDrawnFrameIndex = targetFrameIndex;
      lastDrawnImage = frame;
    }
    // 目标帧还没加载完成时:什么都不画,画布保留上一次成功绘制的内容
    // (canvas 本身不会自动清空,所以"保持上一帧"是天然行为,不需要额外
    // 代码去"复制上一帧"。这里的分支只是让这个决策在代码里显式可见)。

    // 目标帧变化后,把加载优先级重新对齐到新的滚动位置。
    reprioritizeIdleQueue();
  }

  // =====================================================================
  // 帧加载
  // =====================================================================

  function loadFrame(tier: FrameTier, frameIndex: number, eager: boolean): void {
    if (destroyed) return;
    if (frameCache.has(frameIndex) || inFlightImages.has(frameIndex)) return;

    const img = new Image();
    // fetchPriority 是较新的属性,并非所有浏览器都支持(尤其是构建这个
    // 参考实现时 Safari 的支持情况不确定),用特性检测而不是直接赋值报错。
    if (eager && 'fetchPriority' in img) {
      (img as HTMLImageElement & { fetchPriority: string }).fetchPriority = 'high';
    }
    img.decoding = 'async';
    inFlightImages.set(frameIndex, img);

    img.onload = () => {
      if (destroyed) return;
      inFlightImages.delete(frameIndex);
      frameCache.set(frameIndex, img);
      // 如果这张刚加载完的帧正好是当前目标帧,触发一次绘制。
      if (frameIndex === targetFrameIndex) {
        scheduleDraw();
      }
    };
    img.onerror = () => {
      // 单帧加载失败不应该让整个体验崩溃:清理状态,保留"保持上一帧"的
      // 行为,后续滚动经过这一帧时画面只是不会更新,不会报错传播。
      inFlightImages.delete(frameIndex);
    };

    img.src = frameUrl(tier, frameIndex);
  }

  /** 中断所有仍在加载中的图片请求(destroy / 分档切换时调用)。 */
  function abortInFlightLoads(): void {
    inFlightImages.forEach((img) => {
      img.onload = null;
      img.onerror = null;
      // 清空 src 是浏览器里"取消一个 <img> 请求"事实上的标准做法:
      // Image 对象没有像 fetch 那样的 AbortController 可用。
      img.src = '';
    });
    inFlightImages.clear();
  }

  // ---- 空闲加载队列 --------------------------------------------------

  /** 尚未加载、也不在 in-flight 集合里的帧序号集合。 */
  let idleQueue: Set<number> = new Set();

  function buildIdleQueue(frameCount: number): void {
    idleQueue = new Set();
    for (let i = 1; i < frameCount; i += 1) {
      // 帧 0 由 loadFrame(..., eager=true) 单独立即加载,不进入 idle 队列。
      idleQueue.add(i);
    }
  }

  /** 每次目标帧变化时调用:不重建队列,只是让"下一批要加载谁"重新贴近当前滚动位置。 */
  function reprioritizeIdleQueue(): void {
    // 队列本身用集合存储、每次取值时按距离排序,天然支持"优先级随目标帧
    // 漂移"的需求,不需要额外的重建成本。
  }

  function popNearestQueuedFrame(): number | null {
    let best: number | null = null;
    let bestDistance = Infinity;
    idleQueue.forEach((frameIndex) => {
      const distance = Math.abs(frameIndex - targetFrameIndex);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = frameIndex;
      }
    });
    if (best !== null) {
      idleQueue.delete(best);
    }
    return best;
  }

  function idleLoadTick(deadline: IdleDeadline): void {
    if (destroyed) return;
    const tier = currentTier;

    // 每个 idle 窗口内尽量多加载几帧,但要给 timeRemaining 留余量:
    // 图片解码本身发生在浏览器内部线程,这里只是发起请求,成本很低,
    // 但仍然设置一个硬上限(20 帧/tick)防止极端情况下的失控循环。
    let guard = 0;
    while (
      idleQueue.size > 0 &&
      guard < 20 &&
      (deadline.didTimeout || deadline.timeRemaining() > 1)
    ) {
      const next = popNearestQueuedFrame();
      if (next === null) break;
      loadFrame(tier, next, false);
      guard += 1;
    }

    if (idleQueue.size > 0 && !destroyed) {
      const handle = ric(idleLoadTick);
      pendingIdleHandles.add(handle);
    }
  }

  function startIdleLoading(): void {
    const handle = ric(idleLoadTick);
    pendingIdleHandles.add(handle);
  }

  function cancelIdleLoading(): void {
    pendingIdleHandles.forEach((handle) => cic(handle));
    pendingIdleHandles.clear();
  }

  // =====================================================================
  // 滚动进度 -> 帧序号 的确定性映射
  // =====================================================================

  function progressToFrameIndex(progress: number, frameCount: number): number {
    const clamped = Math.min(1, Math.max(0, progress));
    // Math.floor + clamp 到 [0, frameCount-1]:progress 恰好为 1 时不会
    // 越界指向一个不存在的帧。
    return Math.min(frameCount - 1, Math.floor(clamped * frameCount));
  }

  function onScrollProgress(progress: number): void {
    const nextIndex = progressToFrameIndex(progress, currentFrameCount);
    if (nextIndex !== targetFrameIndex) {
      targetFrameIndex = nextIndex;
    }
    // 即使帧序号没变也调度一次:保证 resize 等场景下画面依然是最新状态。
    // scheduleDraw 内部已经做了"同一帧只画一次"的合并,这里重复调用零成本。
    scheduleDraw();
  }

  // =====================================================================
  // ScrollTrigger 生命周期(每个 tier / reduced-motion 切换都会重建)
  // =====================================================================

  function createScrollTrigger(): void {
    const st = ScrollTrigger.create({
      trigger: triggerElement,
      start: 'top top',
      end: 'bottom bottom',
      pin,
      // scrub 留空(不设为 true/数字):我们不用 GSAP 去补间任何属性,
      // 只是借助 ScrollTrigger 现成的、经过跨浏览器测试的进度计算
      // (onUpdate 回调本身已经是在 GSAP 自己的 ticker/rAF 循环里触发,
      // 但我们仍然通过 scheduleDraw 再包一层,保证绘制逻辑不和具体的
      // "进度来源"绑死,换成手写 IntersectionObserver 也能复用)。
      onUpdate: (self) => {
        onScrollProgress(self.progress);
      },
    });
    ownTriggers.add(st);
  }

  function killOwnScrollTriggers(): void {
    // 明确要求:只清理本实例创建的 trigger,不能盲目 ScrollTrigger.getAll()
    // 全杀。页面上其他组件(比如别的 hero、别的视差效果)可能也注册了
    // ScrollTrigger,如果这里无差别清空,会把它们也一起干掉。
    ScrollTrigger.getAll().forEach((t) => {
      if (ownTriggers.has(t)) {
        t.kill();
        ownTriggers.delete(t);
      }
    });
  }

  // =====================================================================
  // 分档(tier)构建 / 拆除
  // =====================================================================

  function teardownTier(): void {
    killOwnScrollTriggers();
    cancelIdleLoading();
    abortInFlightLoads();
    frameCache = new Map();
    idleQueue = new Set();
    targetFrameIndex = 0;
    lastDrawnFrameIndex = -1;
    // 注意:不清 lastDrawnImage,resize/重建期间用它保底重绘,
    // 避免画面闪烁成空白。
  }

  function buildTier(tier: FrameTier): void {
    currentTier = tier;
    currentFrameCount = tier === 'desktop' ? desktopFrameCount : mobileFrameCount;

    fitCanvas();

    // 帧 0 立即加载并绘制:它是 canvas 版本的"第一屏内容",不经过 idle
    // 队列排队。真正承担 LCP 职责的是宿主 Astro 组件里那张静态 <img>
    // poster(见 HeroScrollFilm.astro),这里的 eager 加载只是为了让
    // canvas 尽快追上 poster,交接时不产生视觉跳变。
    loadFrame(tier, 0, true);
    // 帧 0 是同步发起的请求,画一次以防它已经命中浏览器缓存、onload
    // 同步触发的边缘情况(部分浏览器对已缓存图片会同步回调 onload)。
    scheduleDraw();

    buildIdleQueue(currentFrameCount);
    startIdleLoading();

    if (!reducedMotion) {
      createScrollTrigger();
    }

    onFrameTierChange?.(tier);
  }

  function rebuildTier(tier: FrameTier): void {
    teardownTier();
    buildTier(tier);
  }

  // =====================================================================
  // reduced-motion 处理
  // =====================================================================

  function applyReducedMotion(matches: boolean): void {
    reducedMotion = matches;
    killOwnScrollTriggers();
    cancelIdleLoading();

    if (matches) {
      // 缩减动效:只画静态的第 0 帧,完全不注册滚动触发,不预取其余帧,
      // 节省流量和电量,同时满足无障碍/晕动症用户的偏好。
      idleQueue = new Set();
      if (!frameCache.has(0)) {
        loadFrame(currentTier, 0, true);
      } else {
        targetFrameIndex = 0;
        scheduleDraw();
      }
    } else {
      // 从"缩减动效"恢复为正常模式:重新建立完整的帧队列和滚动触发。
      buildIdleQueue(currentFrameCount);
      startIdleLoading();
      createScrollTrigger();
    }
  }

  // =====================================================================
  // 断点(desktop/mobile)越界检测
  // =====================================================================

  const tierMediaQuery = window.matchMedia(desktopBreakpoint);

  function checkTierBoundary(): void {
    const shouldBeDesktop = tierMediaQuery.matches;
    const nextTier: FrameTier = shouldBeDesktop ? 'desktop' : 'mobile';
    if (nextTier !== currentTier) {
      rebuildTier(nextTier);
    }
  }

  // matchMedia.addEventListener 在较新浏览器上可用;老版本 Safari(< 14)
  // 只支持已废弃的 addListener。两者都做特性检测,取较新的 API 优先。
  function addMediaListener(mq: MediaQueryList, handler: (e: MediaQueryListEvent) => void): () => void {
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler);
      return () => mq.removeEventListener('change', handler);
    }
    // 退化到旧版 API(部分 TS lib 版本里类型定义已移除 addListener,这里用
    // any 兼容,仅作为老 Safari 的兜底路径)。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mq as any).addListener(handler);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return () => (mq as any).removeListener(handler);
  }

  const removeTierListener = addMediaListener(tierMediaQuery, () => checkTierBoundary());

  const reducedMotionMediaQuery = window.matchMedia(reducedMotionQuery);
  const removeReducedMotionListener = addMediaListener(reducedMotionMediaQuery, (e) => applyReducedMotion(e.matches));

  window.addEventListener('resize', onResize);

  // =====================================================================
  // 初始化入口
  // =====================================================================

  buildTier(currentTier);
  if (reducedMotion) {
    // 初始状态就是 reduce-motion:立刻应用一次,跳过滚动触发注册。
    applyReducedMotion(true);
  }

  // =====================================================================
  // 销毁
  // =====================================================================

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;

    killOwnScrollTriggers();
    cancelIdleLoading();
    abortInFlightLoads();

    if (rafHandle) {
      window.cancelAnimationFrame(rafHandle);
      rafHandle = 0;
    }
    window.clearTimeout(resizeTimeout);

    window.removeEventListener('resize', onResize);
    removeTierListener();
    removeReducedMotionListener();

    // 清空画布并重置 transform,避免有引用残留 canvas 元素的代码
    // (比如 React 严格模式下的重复渲染)看到一个"卡在最后一帧"的画布。
    ctx!.setTransform(1, 0, 0, 1, 0, 0);
    ctx!.clearRect(0, 0, canvas.width, canvas.height);

    frameCache.clear();
    idleQueue.clear();

    // 上面这一整套清理存在的唯一理由:一个忘记 removeEventListener 的
    // scroll/resize 监听器,加上没有被清空的图片缓存,会一直占用内存、
    // 一直响应事件。用户感知到的现象就是"标签页切换回来变白屏重新加载":
    // iOS Safari 在后台标签内存压力大时会直接把整个页面进程杀掉重开,
    // 而"内存压力大"的常见元凶正是这种没清理干净的长生命周期组件。
  }

  return { destroy };
}
