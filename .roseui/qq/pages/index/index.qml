<!-- pages/index/index.qml - QQ QML view for the ROSE canvas. -->
<view class="rose-root">
  <view class="rose-bar">
    <text class="rose-title">{{status}}</text>
  </view>
  <canvas type="2d" id="rose" class="rose-canvas" bindtap="onRoseTap" bindtouchstart="onRoseTouchStart" bindtouchmove="onRoseTouchMove" bindtouchend="onRoseTouchEnd"></canvas>
  <view qq:if="{{ops > 0}}" class="rose-meta">
    <text class="rose-meta-item">logical {{width}}x{{height}}</text>
    <text class="rose-meta-item">{{ops}} ops</text>
    <text class="rose-meta-item">{{appId}}</text>
  </view>
  <button class="rose-refresh" size="mini" bindtap="onRefreshTap">refresh</button>
</view>
