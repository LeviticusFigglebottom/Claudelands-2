// Touch controls for phones and tablets.
//
// Auto-detects: on when the primary pointer is coarse (a phone or tablet) or
// the moment a finger touches the screen; off again on a touchscreen laptop as
// soon as a real key is pressed. Keyboard-and-mouse play is untouched.
//
// Everything routes through the game's existing input: buttons dispatch the
// same KeyboardEvents the keyboard would (so on-foot, driving, panels and
// cinematics all behave exactly as they do with keys), the stick holds
// W/A/S/D (+Shift at the rim to sprint/boost), and looking/firing/aiming call
// small hooks on the Player.

import { state } from '../game/state';

export type TouchMode = 'menu' | 'cine' | 'panel' | 'drive' | 'play';

export interface TouchHooks {
  look: (dx: number, dy: number) => void;
  fire: (on: boolean) => void;
  ads: (on: boolean) => void;
  adsOn: () => boolean;
  mode: () => TouchMode;
}

/** Keep a finger's moves coming to its control even off its edge; some browsers refuse, which is fine. */
function capture(el: Element, id: number): void { try { el.setPointerCapture(id); } catch { /* not capturable: moves still arrive while over it */ } }

const LOOK_GAIN = 1.25;          // CSS px of finger travel -> mouse movement px
const STICK_DEAD = 0.35;
const STICK_RUN = 0.92;

interface Btn { id: string; label: string; code?: string; hold?: boolean; modes: TouchMode[]; cls: string; act?: () => void; drawer?: boolean }

class TouchControls {
  active = false;
  private hooks: TouchHooks | null = null;
  private root: HTMLDivElement | null = null;
  private mode: TouchMode | '' = '';  // '' forces the first update to lay everything out
  private held = new Set<string>();              // key codes we are holding down
  private stick: { id: number; ox: number; oy: number; x: number; y: number } | null = null;
  private lookId = -1;
  private lookX = 0;
  private lookY = 0;
  private fireId = -1;
  private coarse = false;
  private knob: HTMLDivElement | null = null;
  private ring: HTMLDivElement | null = null;
  private btnEls = new Map<string, HTMLElement>();
  private drawerOpen = false;

  init(hooks: TouchHooks): void {
    this.hooks = hooks;
    this.coarse = matchMedia('(pointer: coarse)').matches && (navigator.maxTouchPoints ?? 0) > 0;
    // first finger anywhere switches touch mode on (tablets with mice, laptops with screens)
    window.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' && !this.active) this.setActive(true);
    }, true);
    // a real key press on a non-touch-first device: back to keyboard and mouse
    window.addEventListener('keydown', (e) => {
      if (e.isTrusted && this.active && !this.coarse) this.setActive(false);
    }, true);
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.releaseAll(); });
    if (this.coarse) this.setActive(true);
    const tick = (): void => { this.update(); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }

  private setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    if (on) {
      if (!this.root) this.build();
      this.root!.style.display = '';
      document.documentElement.classList.add('touch-play');
    } else {
      this.releaseAll();
      if (this.root) this.root.style.display = 'none';
      document.documentElement.classList.remove('touch-play');
    }
  }

  // ------------------------------------------------------------------ keys
  private key(code: string, down: boolean): void {
    if (down) { if (this.held.has(code)) return; this.held.add(code); } else { if (!this.held.delete(code)) return; }
    const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code.startsWith('Digit') ? code.slice(5) : code === 'Space' ? ' ' : code;
    document.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code, key, bubbles: true, cancelable: true }));
  }
  private tap(code: string): void {
    this.key(code, true);
    setTimeout(() => this.key(code, false), 90);
  }

  private releaseAll(): void {
    for (const c of [...this.held]) this.key(c, false);
    this.stick = null;
    this.lookId = -1;
    if (this.fireId >= 0) { this.fireId = -1; this.hooks?.fire(false); }
    if (this.hooks?.adsOn()) this.hooks.ads(false);
    this.drawStick();
  }

  private nextWeapon(): void {
    const n = state.equippedWeapons.length;
    for (let i = 1; i <= n; i++) {
      const s = (state.activeSlot + i) % n;
      if (state.equippedWeapons[s]) { if (s !== state.activeSlot) this.tap('Digit' + (s + 1)); return; }
    }
  }

  // ------------------------------------------------------------------ ui
  private buttons(): Btn[] {
    const P: TouchMode[] = ['play'];
    const PD: TouchMode[] = ['play', 'drive'];
    return [
      // right-hand cluster, on foot
      { id: 'fire', label: 'FIRE', modes: P, cls: 'tc-fire' },
      { id: 'ads', label: 'AIM', modes: P, cls: 'tc-ads', act: () => this.hooks?.ads(!this.hooks.adsOn()) },
      { id: 'jump', label: 'JUMP', code: 'Space', hold: true, modes: PD, cls: 'tc-jump' },
      { id: 'reload', label: 'RELOAD', code: 'KeyR', modes: P, cls: 'tc-reload' },
      { id: 'skill', label: 'SKILL', code: 'KeyF', modes: P, cls: 'tc-skill' },
      { id: 'nade', label: 'NADE', code: 'KeyG', modes: P, cls: 'tc-nade' },
      { id: 'use', label: 'USE', code: 'KeyE', modes: P, cls: 'tc-use' },
      { id: 'swap', label: 'SWAP', modes: P, cls: 'tc-swap', act: () => this.nextWeapon() },
      // behind the wheel
      { id: 'drift', label: 'DRIFT', code: 'KeyE', hold: true, modes: ['drive'], cls: 'tc-drift' },
      { id: 'boost', label: 'BOOST', code: 'ShiftLeft', hold: true, modes: ['drive'], cls: 'tc-boost' },
      { id: 'exit', label: 'EXIT', code: 'KeyF', modes: ['drive'], cls: 'tc-exit' },
      // menus live in one drawer so the top edge stays clear for the HUD
      { id: 'menu', label: '☰ MENU', modes: PD, cls: 'tc-top tc-menu', act: () => this.toggleDrawer() },
      { id: 'pause', label: 'PAUSE', code: 'Escape', modes: PD, cls: 'tc-top tc-d tc-d1', drawer: true },
      { id: 'inv', label: 'GEAR', code: 'Tab', modes: PD, cls: 'tc-top tc-d tc-d2', drawer: true },
      { id: 'map', label: 'MAP', code: 'KeyM', modes: PD, cls: 'tc-top tc-d tc-d3', drawer: true },
      { id: 'quests', label: 'QUESTS', code: 'KeyJ', modes: PD, cls: 'tc-top tc-d tc-d4', drawer: true },
      { id: 'skills', label: 'SKILLS', code: 'KeyK', modes: P, cls: 'tc-top tc-d tc-d5', drawer: true },
      { id: 'party', label: 'PARTY', code: 'KeyP', modes: P, cls: 'tc-top tc-d tc-d6', drawer: true },
      { id: 'uplink', label: 'TRAVEL', code: 'KeyT', modes: P, cls: 'tc-top tc-d tc-d7', drawer: true },
      // panels (their own tabs are tappable) and cinematics
      { id: 'back', label: '✕ BACK', code: 'Escape', modes: ['panel'], cls: 'tc-top tc-t1 tc-wide' },
      { id: 'skip', label: 'SKIP ›', code: 'Enter', modes: ['cine'], cls: 'tc-top tc-t1 tc-wide' },
    ];
  }

  private build(): void {
    const css = document.createElement('style');
    css.textContent = `
#touch-ui{position:fixed;inset:0;z-index:9000;pointer-events:none;touch-action:none;user-select:none;-webkit-user-select:none;
  --u:clamp(42px,9.5vmin,70px);font:700 calc(var(--u)*0.22)/1 system-ui,sans-serif;letter-spacing:.04em}
#touch-ui .tc-zone{position:absolute;top:calc(var(--u)*1.3);bottom:0;pointer-events:auto;touch-action:none}
#touch-ui .tc-left{left:0;width:42%}
#touch-ui .tc-right{right:0;width:58%}
#touch-ui .tc-btn{position:absolute;pointer-events:auto;touch-action:none;display:flex;align-items:center;justify-content:center;
  width:var(--u);height:var(--u);border-radius:50%;color:rgba(255,240,215,.92);background:rgba(20,14,10,.38);
  border:2px solid rgba(255,214,140,.55);text-shadow:0 1px 2px #000;box-sizing:border-box}
#touch-ui .tc-btn.on{background:rgba(255,190,80,.45);border-color:#ffd27a}
#touch-ui .tc-fire{width:calc(var(--u)*1.65);height:calc(var(--u)*1.65);right:calc(var(--u)*0.5 + env(safe-area-inset-right));bottom:calc(var(--u)*0.55);
  font-size:calc(var(--u)*0.3);background:rgba(160,40,20,.42);border-color:rgba(255,120,80,.75)}
#touch-ui .tc-ads{right:calc(var(--u)*2.45 + env(safe-area-inset-right));bottom:calc(var(--u)*0.4)}
#touch-ui .tc-jump{right:calc(var(--u)*2.3 + env(safe-area-inset-right));bottom:calc(var(--u)*1.55)}
#touch-ui .tc-reload{right:calc(var(--u)*0.35 + env(safe-area-inset-right));bottom:calc(var(--u)*2.45)}
#touch-ui .tc-skill{right:calc(var(--u)*1.5 + env(safe-area-inset-right));bottom:calc(var(--u)*2.75)}
#touch-ui .tc-nade{right:calc(var(--u)*3.45 + env(safe-area-inset-right));bottom:calc(var(--u)*0.55)}
#touch-ui .tc-use{right:calc(var(--u)*3.35 + env(safe-area-inset-right));bottom:calc(var(--u)*2.15)}
#touch-ui .tc-swap{right:calc(var(--u)*0.45 + env(safe-area-inset-right));bottom:calc(var(--u)*3.6)}
#touch-ui .tc-drift{width:calc(var(--u)*1.5);height:calc(var(--u)*1.5);right:calc(var(--u)*0.5 + env(safe-area-inset-right));bottom:calc(var(--u)*0.6)}
#touch-ui .tc-boost{right:calc(var(--u)*2.3 + env(safe-area-inset-right));bottom:calc(var(--u)*0.5)}
#touch-ui .tc-exit{right:calc(var(--u)*0.5 + env(safe-area-inset-right));bottom:calc(var(--u)*2.4)}
#touch-ui .tc-drive-jump{right:calc(var(--u)*2.3 + env(safe-area-inset-right));bottom:calc(var(--u)*1.7)}
#touch-ui .tc-top{top:calc(var(--u)*0.2 + env(safe-area-inset-top));width:auto;height:calc(var(--u)*0.72);border-radius:calc(var(--u)*0.36);
  padding:0 calc(var(--u)*0.25);font-size:calc(var(--u)*0.2)}
#touch-ui .tc-t1{right:calc(var(--u)*0.3 + env(safe-area-inset-right));min-width:calc(var(--u)*0.72)}
#touch-ui .tc-wide{min-width:calc(var(--u)*1.8)}
#touch-ui .tc-menu{top:calc(var(--u)*0.2 + 112px);right:calc(8px + env(safe-area-inset-right))}
#touch-ui .tc-d{top:calc(var(--u)*0.2 + 112px);min-width:calc(var(--u)*1.35);background:rgba(20,14,10,.78)}
#touch-ui .tc-d1{right:calc(8px + var(--u)*1.75)}
#touch-ui .tc-d2{right:calc(8px + var(--u)*3.25)}
#touch-ui .tc-d3{right:calc(8px + var(--u)*4.75)}
#touch-ui .tc-d4{right:calc(8px + var(--u)*6.25)}
#touch-ui .tc-d5{right:calc(8px + var(--u)*7.75)}
#touch-ui .tc-d6{right:calc(8px + var(--u)*9.25)}
#touch-ui .tc-d7{right:calc(8px + var(--u)*10.75)}
/* the desktop HUD, shrunk and moved out from under the thumbs */
html.touch-play #hud-vitals{transform:scale(.62);transform-origin:left bottom;left:10px;bottom:10px}
html.touch-play #hud-ammo{right:auto;left:50%;bottom:28px;min-width:0;text-align:center;transform:translateX(-50%) scale(.6);transform-origin:center bottom}
html.touch-play #hud-ammo .slots{justify-content:center}
html.touch-play #hud-skill{right:auto;left:calc(50% + 92px);bottom:30px;transform:scale(.6);transform-origin:left bottom}
html.touch-play #hud-xp{bottom:4px;width:34%}
html.touch-play #hud-zone{transform:scale(.62);transform-origin:left top;left:10px;top:8px}
html.touch-play #quest-tracker{transform:scale(.62);transform-origin:left top;left:10px;top:46px}
html.touch-play #hud-money{transform:scale(.62);transform-origin:right top;right:118px;top:8px}
html.touch-play #minimap{transform:scale(.6);transform-origin:right top;right:8px;top:8px}
html.touch-play #compass{top:4px;width:min(560px,34vw)}
#touch-ui .tc-ring{position:absolute;width:calc(var(--u)*2.6);height:calc(var(--u)*2.6);margin:calc(var(--u)*-1.3) 0 0 calc(var(--u)*-1.3);
  border-radius:50%;border:2px solid rgba(255,214,140,.45);background:rgba(20,14,10,.25);pointer-events:none}
#touch-ui .tc-knob{position:absolute;width:calc(var(--u)*0.95);height:calc(var(--u)*0.95);margin:calc(var(--u)*-0.475) 0 0 calc(var(--u)*-0.475);
  border-radius:50%;background:rgba(255,214,140,.5);pointer-events:none}
#touch-ui .tc-rotate{position:absolute;left:50%;top:40%;transform:translate(-50%,-50%);padding:14px 18px;border-radius:12px;
  background:rgba(10,8,6,.8);color:#ffe9c4;font-size:15px;display:none;text-align:center}
@media (orientation:portrait){#touch-ui .tc-rotate{display:block}}
`;
    document.head.appendChild(css);
    const root = document.createElement('div');
    root.id = 'touch-ui';
    this.root = root;

    const left = document.createElement('div');
    left.className = 'tc-zone tc-left';
    const right = document.createElement('div');
    right.className = 'tc-zone tc-right';
    root.append(left, right);
    this.ring = document.createElement('div');
    this.ring.className = 'tc-ring';
    this.knob = document.createElement('div');
    this.knob.className = 'tc-knob';
    root.append(this.ring, this.knob);

    // stick
    left.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (this.stick) return;
      capture(left, e.pointerId);
      this.stick = { id: e.pointerId, ox: e.clientX, oy: e.clientY, x: e.clientX, y: e.clientY };
      this.applyStick();
    });
    left.addEventListener('pointermove', (e) => {
      if (!this.stick || e.pointerId !== this.stick.id) return;
      this.stick.x = e.clientX; this.stick.y = e.clientY;
      this.applyStick();
    });
    const stickUp = (e: PointerEvent): void => {
      if (!this.stick || e.pointerId !== this.stick.id) return;
      this.stick = null;
      this.applyStick();
    };
    left.addEventListener('pointerup', stickUp);
    left.addEventListener('pointercancel', stickUp);

    // look
    right.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (this.lookId >= 0) return;
      capture(right, e.pointerId);
      this.lookId = e.pointerId; this.lookX = e.clientX; this.lookY = e.clientY;
    });
    right.addEventListener('pointermove', (e) => this.lookMove(e));
    const lookUp = (e: PointerEvent): void => { if (e.pointerId === this.lookId) this.lookId = -1; };
    right.addEventListener('pointerup', lookUp);
    right.addEventListener('pointercancel', lookUp);

    for (const b of this.buttons()) {
      const el = document.createElement('div');
      el.className = 'tc-btn ' + b.cls;
      if (b.id === 'jump') el.dataset.drive = 'tc-drive-jump';
      el.textContent = b.label;
      el.dataset.modes = b.modes.join(' ');
      if (b.drawer) el.dataset.drawer = '1';
      this.btnEls.set(b.id, el);
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault(); e.stopPropagation();
        capture(el, e.pointerId);
        if (b.id === 'fire') {
          this.fireId = e.pointerId; this.lookX = e.clientX; this.lookY = e.clientY;
          this.hooks?.fire(true);
          el.classList.add('on');
          return;
        }
        if (b.act) { b.act(); return; }
        if (!b.code) return;
        if (b.hold) { this.key(b.code, true); el.classList.add('on'); } else this.tap(b.code);
        if (b.drawer) { this.drawerOpen = false; this.relayout(); }
      });
      // FIRE doubles as a look pad: drag while shooting to track a target
      el.addEventListener('pointermove', (e) => { if (b.id === 'fire') this.lookMove(e); });
      const up = (e: PointerEvent): void => {
        if (b.id === 'fire') {
          if (e.pointerId === this.fireId) { this.fireId = -1; this.hooks?.fire(false); el.classList.remove('on'); }
          return;
        }
        if (b.hold && b.code) { this.key(b.code, false); el.classList.remove('on'); }
      };
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
      root.appendChild(el);
    }

    const rot = document.createElement('div');
    rot.className = 'tc-rotate';
    rot.textContent = 'Turn your phone sideways to play';
    root.appendChild(rot);

    root.style.display = 'none';
    document.body.appendChild(root);
    this.drawStick();
  }

  private toggleDrawer(): void {
    this.drawerOpen = !this.drawerOpen;
    this.relayout();
  }

  private relayout(): void {
    const m = this.mode;
    for (const el of this.btnEls.values()) {
      const inMode = (el.dataset.modes ?? '').split(' ').includes(m);
      el.style.display = inMode && (el.dataset.drawer !== '1' || this.drawerOpen) ? '' : 'none';
      const alt = el.dataset.drive;
      if (alt) el.classList.toggle(alt, m === 'drive');
    }
    this.btnEls.get('menu')?.classList.toggle('on', this.drawerOpen);
    this.drawStick();
  }

  private lookMove(e: PointerEvent): void {
    const mine = e.pointerId === this.lookId || e.pointerId === this.fireId;
    if (!mine || (this.mode !== 'play' && this.mode !== 'drive')) return;
    const dx = e.clientX - this.lookX, dy = e.clientY - this.lookY;
    this.lookX = e.clientX; this.lookY = e.clientY;
    this.hooks?.look(dx * LOOK_GAIN, dy * LOOK_GAIN);
  }

  private applyStick(): void {
    const s = this.stick;
    let vx = 0, vy = 0, len = 0;
    if (s) {
      const r = this.unit() * 1.3;
      vx = (s.x - s.ox) / r; vy = (s.y - s.oy) / r;
      len = Math.hypot(vx, vy);
      if (len > 1) { vx /= len; vy /= len; len = 1; }
    }
    this.key('KeyW', vy < -STICK_DEAD);
    this.key('KeyS', vy > STICK_DEAD);
    this.key('KeyA', vx < -STICK_DEAD);
    this.key('KeyD', vx > STICK_DEAD);
    // pushing to the rim sprints (on foot) or boosts (driving); the BOOST button holds it too
    if (!this.btnEls.get('boost')?.classList.contains('on')) this.key('ShiftLeft', len >= STICK_RUN);
    this.drawStick();
  }

  private unit(): number {
    return Math.min(70, Math.max(42, Math.min(innerWidth, innerHeight) * 0.095));
  }

  private drawStick(): void {
    if (!this.ring || !this.knob) return;
    const u = this.unit();
    const show = this.mode === 'play' || this.mode === 'drive';
    const s = this.stick;
    const ox = s ? s.ox : u * 2.2, oy = s ? s.oy : innerHeight - u * 3.2;
    let kx = ox, ky = oy;
    if (s) {
      const r = u * 1.3, dx = s.x - s.ox, dy = s.y - s.oy, l = Math.hypot(dx, dy);
      const k = l > r ? r / l : 1;
      kx = ox + dx * k; ky = oy + dy * k;
    }
    this.ring.style.display = this.knob.style.display = show ? '' : 'none';
    this.ring.style.left = ox + 'px'; this.ring.style.top = oy + 'px';
    this.ring.style.opacity = s ? '1' : '0.45';
    this.knob.style.left = kx + 'px'; this.knob.style.top = ky + 'px';
    this.knob.style.opacity = s ? '1' : '0.45';
  }

  private update(): void {
    if (!this.active || !this.hooks || !this.root) return;
    const m = this.hooks.mode();
    if (m !== this.mode) {
      const wasLive = this.mode === 'play' || this.mode === 'drive';
      this.mode = m;
      if (wasLive) this.releaseAll();
      const live = m === 'play' || m === 'drive';
      for (const z of this.root.querySelectorAll<HTMLElement>('.tc-zone')) z.style.display = live ? '' : 'none';
      if (!live) this.drawerOpen = false;
      this.relayout();
    }
    const ads = this.btnEls.get('ads');
    if (ads) ads.classList.toggle('on', this.hooks.adsOn());
  }
}

export const touchControls = new TouchControls();
