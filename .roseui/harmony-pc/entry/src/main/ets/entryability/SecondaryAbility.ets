import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';

export default class SecondaryAbility extends UIAbility {
  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Secondary', (err) => {
      if (err.code) {
        console.error('roseui secondary loadContent failed: ' + JSON.stringify(err));
      }
    });
  }
}
