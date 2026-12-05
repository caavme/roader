import type { Vec2 } from '../model/vec';

/** Maps world metres to CSS pixels. `center` is the world point at the middle of the view. */
export class Camera {
  center: Vec2 = { x: 0, y: 0 };
  /** CSS pixels per metre. */
  zoom = 3;
  width = 1;
  height = 1;

  static readonly MIN_ZOOM = 0.25;
  static readonly MAX_ZOOM = 40;

  worldToScreen(p: Vec2): Vec2 {
    return {
      x: (p.x - this.center.x) * this.zoom + this.width / 2,
      y: (p.y - this.center.y) * this.zoom + this.height / 2,
    };
  }

  screenToWorld(p: Vec2): Vec2 {
    return {
      x: (p.x - this.width / 2) / this.zoom + this.center.x,
      y: (p.y - this.height / 2) / this.zoom + this.center.y,
    };
  }

  panBy(dxPx: number, dyPx: number): void {
    this.center = { x: this.center.x - dxPx / this.zoom, y: this.center.y - dyPx / this.zoom };
  }

  /** Zoom by `factor`, keeping the world point under `screenPt` fixed. */
  zoomAt(screenPt: Vec2, factor: number): void {
    const before = this.screenToWorld(screenPt);
    this.zoom = Math.max(Camera.MIN_ZOOM, Math.min(Camera.MAX_ZOOM, this.zoom * factor));
    const after = this.screenToWorld(screenPt);
    this.center = { x: this.center.x + before.x - after.x, y: this.center.y + before.y - after.y };
  }

  /** Visible world rectangle. */
  bounds() {
    const a = this.screenToWorld({ x: 0, y: 0 });
    const b = this.screenToWorld({ x: this.width, y: this.height });
    return { minX: a.x, minY: a.y, maxX: b.x, maxY: b.y };
  }
}
