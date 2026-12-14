import window from '@ohos.window';
import common from '@ohos.app.ability.common';
import Want from '@ohos.app.ability.Want';

export interface PcWindowState {
  width: number;
  height: number;
  dpr: number;
}
export type PcListener = (state: PcWindowState) => void;

/** Owns the PC window stage: resize events, limits and the second window. */
export class PcWindowController {
  private stage: window.WindowStage | null = null;
  private main: window.Window | null = null;
  private sub: window.Window | null = null;
  private state: PcWindowState = { width: 1280, height: 800, dpr: 1 };
  private listeners: PcListener[] = [];

  onCreate(stage: window.WindowStage): void {
    this.stage = stage;
    const win = stage.getMainWindowSync();
    this.main = win;
    try {
      win.setWindowLimits({ minWidth: 960, minHeight: 600, maxWidth: 0, maxHeight: 0 });
    } catch (e) {
      console.error('roseui setWindowLimits: ' + JSON.stringify(e));
    }
    win.on('windowSizeChange', (size: window.Size) => {
      this.state = {
        width: Math.max(960, size.width),
        height: Math.max(600, size.height),
        dpr: this.state.dpr,
      };
      this.emit();
    });
    const rect = win.getWindowProperties().windowRect;
    this.state = {
      width: Math.max(960, rect.width),
      height: Math.max(600, rect.height),
      dpr: this.state.dpr,
    };
    this.emit();
  }

  private emit(): void {
    for (let i = 0; i < this.listeners.length; i++) {
      this.listeners[i](this.state);
    }
  }

  subscribe(listener: PcListener): void {
    this.listeners.push(listener);
    listener(this.state);
  }

  current(): PcWindowState {
    return this.state;
  }

  /** Multi-window path 1: an in-process sub-window hosting pages/Secondary. */
  openSecondaryWindow(): void {
    if (this.stage === null) {
      return;
    }
    if (this.sub !== null) {
      this.sub.showWindow();
      return;
    }
    this.stage.createSubWindow('roseui-secondary', (err, sub) => {
      if (err.code) {
        console.error('roseui createSubWindow: ' + JSON.stringify(err));
        return;
      }
      this.sub = sub;
      sub.setUIContent('pages/Secondary', (loadErr) => {
        if (loadErr.code) {
          console.error('roseui secondary loadContent: ' + JSON.stringify(loadErr));
        }
      });
      sub.resize(960, 640);
      sub.moveWindowTo(120, 120);
      sub.showWindow();
    });
  }

  /** Multi-window path 2: start the declared second ability in its own window. */
  startSecondaryAbility(context: common.UIAbilityContext): void {
    const want: Want = {
      bundleName: "dev.rosetack.showcase",
      abilityName: 'SecondaryAbility',
      moduleName: 'entry',
      parameters: { source: 'roseui-pc-shortcut' },
    };
    context.startAbility(want, (err) => {
      if (err.code) {
        console.error('roseui startAbility: ' + JSON.stringify(err));
      }
    });
  }
}

let controller: PcWindowController | null = null;
export function pcWindowController(): PcWindowController {
  if (controller === null) {
    controller = new PcWindowController();
  }
  return controller;
}

/** ArkUI onKeyEvent -> stable action ids. KEYCODE_1..9 are 2001..2009. */
export function roseKeyToAction(event: KeyEvent): string {
  let text = '';
  if (event.keyText !== undefined && event.keyText !== null) {
    text = event.keyText.toUpperCase();
  }
  if (text === 'N') {
    return 'action:new-window';
  }
  if (text === 'W') {
    return 'action:close-window';
  }
  if (text === 'R') {
    return 'action:refresh';
  }
  if (text === 'F') {
    return 'action:find';
  }
  if (text === 'S') {
    return 'action:sidebar';
  }
  const digit = event.keyCode - 2000;
  if (digit >= 1 && digit <= 9) {
    return 'node:' + digit;
  }
  return '';
}
