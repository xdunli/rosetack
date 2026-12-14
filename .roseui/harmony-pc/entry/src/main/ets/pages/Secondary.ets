import { RoseTackCanvas } from '../rosetack/RoseTackCanvas';

@Entry
@Component
struct Secondary {
  build() {
    Column() {
      Text('roseui secondary window').fontSize(18).margin(12)
      Stack() {
        RoseTackCanvas({
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
        })
      }
      .width('100%')
      .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#FFFFFFFF')
  }
}
