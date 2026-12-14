import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import { pcWindowController } from '../pc/WindowController';

export default class EntryAbility extends UIAbility {
  onWindowStageCreate(windowStage: window.WindowStage): void {
    pcWindowController().onCreate(windowStage);
    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        console.error('roseui loadContent failed: ' + JSON.stringify(err));
      }
    });
  }

  onWindowStageDestroy(): void {
    console.info('roseui PC window stage destroyed');
  }
}
