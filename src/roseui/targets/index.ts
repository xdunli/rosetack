/**
 * roseui target registry. Every platform emitter takes the same frozen options
 * and returns a complete file set; `host` deliberately emits nothing.
 */
import type { RoseShell, RoseShellOptions, RoseTarget } from '../contract.js';
import { CAPABILITIES as ANDROID_CAPABILITIES, emitShell as emitAndroid } from './android.js';
import { CAPABILITIES as IOS_CAPABILITIES, emitShell as emitIos } from './ios.js';
import { CAPABILITIES as HARMONY_CAPABILITIES, emitShell as emitHarmony } from './harmony.js';
import { CAPABILITIES as HARMONY_PC_CAPABILITIES, emitShell as emitHarmonyPc } from './harmony-pc.js';
import { CAPABILITIES as DESKTOP_CAPABILITIES, emitShell as emitDesktop } from './desktop.js';
import { CAPABILITIES as MAC_CAPABILITIES, emitShell as emitMac } from './mac.js';
import { CAPABILITIES as LINUX_CAPABILITIES, emitShell as emitLinux } from './linux.js';
import { CAPABILITIES as WIN_CAPABILITIES, emitShell as emitWin } from './win.js';
import { CAPABILITIES as WEAPP_CAPABILITIES, emitShell as emitWeapp } from './weapp.js';
import { CAPABILITIES as ALIPAY_CAPABILITIES, emitShell as emitAlipay } from './alipay.js';
import { CAPABILITIES as QQ_CAPABILITIES, emitShell as emitQq } from './qq.js';
import { CAPABILITIES as WEB_CAPABILITIES, emitShell as emitWeb } from './web.js';

export const ROSETACK_TARGETS: readonly RoseTarget[] = [
  'android', 'ios', 'harmony', 'harmony-pc',
  'mac', 'linux', 'win', 'desktop',
  'weapp', 'alipay', 'qq',
  'web', 'host',
];

type Caps = readonly string[];
type Emitter = (opts: RoseShellOptions) => RoseShell;

const CAPS: Readonly<Record<Exclude<RoseTarget, 'host'>, Caps>> = {
  android: ANDROID_CAPABILITIES, ios: IOS_CAPABILITIES,
  harmony: HARMONY_CAPABILITIES, 'harmony-pc': HARMONY_PC_CAPABILITIES,
  desktop: DESKTOP_CAPABILITIES, mac: MAC_CAPABILITIES,
  linux: LINUX_CAPABILITIES, win: WIN_CAPABILITIES,
  weapp: WEAPP_CAPABILITIES, alipay: ALIPAY_CAPABILITIES, qq: QQ_CAPABILITIES,
  web: WEB_CAPABILITIES,
};

const EMITTERS: Readonly<Record<Exclude<RoseTarget, 'host'>, Emitter>> = {
  android: emitAndroid, ios: emitIos,
  harmony: emitHarmony, 'harmony-pc': emitHarmonyPc,
  desktop: emitDesktop, mac: emitMac,
  linux: emitLinux, win: emitWin,
  weapp: emitWeapp, alipay: emitAlipay, qq: emitQq,
  web: emitWeb,
};

export function capabilitiesOf(target: RoseTarget): readonly string[] {
  if (target === 'host') return [];
  const caps = CAPS[target];
  if (!caps) throw new Error('Unknown roseui target: ' + String(target));
  return caps;
}

export function emitShell(target: RoseTarget, opts: Omit<RoseShellOptions, 'target'>): RoseShell {
  if (target === 'host') return { files: {}, entry: '', capabilities: [] };
  const emit = EMITTERS[target];
  if (!emit) throw new Error('Unknown roseui target: ' + String(target));
  return emit({ ...opts, target } as RoseShellOptions);
}
