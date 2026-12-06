import { PageFlip, type PageFlipSettings } from 'page-flip';

type RendererAction = (...args: unknown[]) => unknown;
type Invalidation = 'update' | 'setLeftPage' | 'setRightPage' | 'setPageRect' | 'clearShadow' | 'reload';

interface PageFlipRenderer extends Record<Invalidation, RendererAction> {
  start(): void;
  render(time: number): void;
  startAnimation: RendererAction;
  finishAnimation(): void;
  timer: number;
  animation: unknown;
}

interface PageFlipInteraction {
  getSettings(): PageFlipSettings;
  getUI(): {
    removeHandlers(): void;
    setHandlers(): void;
    getDistElement(): HTMLElement;
    getMousePos(x: number, y: number): { x: number; y: number };
    touchPoint: unknown;
  };
  getRender(): PageFlipRenderer;
  getFlipController(): { stopMove(): void };
  userStop(point: { x: number; y: number }, isSwipe: boolean): void;
}

interface HtmlSheet {
  getElement(): HTMLElement;
  newTemporaryCopy(): HtmlSheet;
  getTemporaryCopy(): HtmlSheet | null;
  hideTemporaryCopy(): void;
}

interface HtmlSheetRenderer {
  clear(): void;
  leftPage: HtmlSheet | null;
  rightPage: HtmlSheet | null;
  flippingPage: HtmlSheet | null;
  bottomPage: HtmlSheet | null;
}

/**
 * StPageFlip 2.0.7 draws on every frame and leaves its frame loop alive
 * after destroy(). Install the scheduler before loadFromHTML starts it.
 * Keep this version-specific adapter at the library boundary.
 */
export class OnDemandPageFlip extends PageFlip {
  private frame: number | undefined;
  private destroyed = false;
  private readonly canvasSheets = new WeakMap<HTMLCanvasElement, HtmlSheet>();

  constructor(element: HTMLElement, settings: PageFlipSettings) {
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    super(element, reducedMotion ? { ...settings, flippingTime: 1, showPageCorners: false } : settings);
    let renderer: PageFlipRenderer;
    Object.defineProperty(this, 'render', {
      configurable: true,
      get: () => renderer,
      set: (value: PageFlipRenderer) => {
        renderer = value;
        this.scheduleRenderer(value);
      },
    });
  }

  private scheduleRenderer(renderer: PageFlipRenderer) {
    if (typeof renderer.render !== 'function') return;
    const invalidate = () => {
      if (this.destroyed || this.frame !== undefined) return;
      this.frame = requestAnimationFrame(() => {
        // A frame's timestamp can precede a flip started just before it.
        renderer.render(performance.now());
        this.frame = undefined;
        if (renderer.animation) invalidate();
      });
    };
    const methods: Invalidation[] = ['update', 'setLeftPage', 'setRightPage', 'setPageRect', 'clearShadow', 'reload'];
    for (const name of methods) {
      const original = renderer[name];
      renderer[name] = (...args) => {
        const result = original.apply(renderer, args);
        invalidate();
        return result;
      };
    }
    const startAnimation = renderer.startAnimation;
    renderer.startAnimation = (...args) => {
      renderer.timer = performance.now();
      const result = startAnimation.apply(renderer, args);
      invalidate();
      return result;
    };
    renderer.start = () => { renderer.update(); };
  }

  /** Finish an in-progress turn or corner fold before an instant page jump. */
  settleTurn() {
    const flip = this as unknown as PageFlipInteraction;
    const renderer = flip.getRender();
    renderer.finishAnimation();
    if (this.getState() !== 'read') {
      flip.getFlipController().stopMove();
      renderer.finishAnimation();
    }
  }

  setPointerInput(enabled: boolean) {
    const flip = this as unknown as PageFlipInteraction;
    const settings = flip.getSettings();
    if (settings.useMouseEvents === enabled) return;
    const ui = flip.getUI();
    if (!enabled) {
      ui.touchPoint = null;
      flip.userStop({ x: 0, y: 0 }, true);
      this.settleTurn();
    }
    ui.removeHandlers();
    settings.useMouseEvents = enabled;
    if (enabled) ui.setHandlers();
  }

  /** Fill a portrait copy created before its source canvas was painted. */
  refreshCanvasCopy(source: HTMLCanvasElement) {
    const target = this.canvasSheets.get(source)?.getTemporaryCopy()?.getElement().querySelector('canvas');
    if (!target || (target.width && target.height)) return;
    if (
      !Number.isSafeInteger(source.width) ||
      !Number.isSafeInteger(source.height) ||
      source.width <= 0 ||
      source.height <= 0 ||
      source.width > 4096 ||
      source.height > 4096 ||
      source.width * source.height > 8_000_000
    ) {
      return;
    }
    target.width = source.width;
    target.height = source.height;
    target.getContext('2d')?.drawImage(source, 0, 0);
  }

  /** Use after mounting canvas-backed HTML sheets that begin hidden. */
  configureCanvasBook() {
    const flip = this as unknown as Pick<PageFlipInteraction, 'getUI'> & {
      getRender(): HtmlSheetRenderer;
      getPageCollection(): { getPages(): HtmlSheet[] };
    };
    const renderer = flip.getRender();
    const rendered = new Set<HtmlSheet>();
    const copyOwners = new Set<HtmlSheet>();

    const ui = flip.getUI();
    ui.getMousePos = (x, y) => {
      const block = ui.getDistElement();
      const bounds = block.getBoundingClientRect();
      return {
        x: (x - bounds.left) * (block.offsetWidth / (bounds.width || 1)),
        y: (y - bounds.top) * (block.offsetHeight / (bounds.height || 1)),
      };
    };

    for (const sheet of flip.getPageCollection().getPages()) {
      const source = sheet.getElement().querySelector('canvas');
      if (source) this.canvasSheets.set(source, sheet);
      const clone = sheet.newTemporaryCopy.bind(sheet);
      sheet.newTemporaryCopy = () => {
        const previous = sheet.getTemporaryCopy();
        const copy = clone();
        if (copy === sheet || copy === previous) return copy;
        copyOwners.add(sheet);
        // cloneNode copies the element and size, but drops the canvas bitmap.
        const target = copy.getElement().querySelector('canvas');
        if (
          source?.width &&
          source.height &&
          source.width <= 4096 &&
          source.height <= 4096 &&
          source.width * source.height <= 8_000_000 &&
          target
        ) {
          target.getContext('2d')?.drawImage(source, 0, 0);
        }
        return copy;
      };
    }

    renderer.clear = () => {
      const active = [renderer.leftPage, renderer.rightPage, renderer.flippingPage, renderer.bottomPage];
      // PageFlip normally rewrites every hidden sheet on every animation frame.
      for (const sheet of rendered) {
        if (!active.includes(sheet)) sheet.getElement().style.cssText = 'display: none';
      }
      rendered.clear();
      for (const sheet of active) if (sheet) rendered.add(sheet);

      for (const owner of copyOwners) {
        if (owner.getTemporaryCopy() === renderer.flippingPage) continue;
        owner.hideTemporaryCopy();
        copyOwners.delete(owner);
      }
    };
  }

  override destroy() {
    this.destroyed = true;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    (this as unknown as Partial<PageFlipInteraction>).getUI?.()?.removeHandlers?.();
    super.destroy();
  }
}
