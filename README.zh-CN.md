<div align="center">

<img src="assets/icon.png" width="170" alt="RoseTack logo">

# RoseTack

**零水合全栈 Web 框架，编译期响应式，内容路由零 JS。**

服务端写出完整文档，浏览器采用已有 DOM；编译期信号只更新变化的节点，内容页可以不发送 JavaScript，同一源码还可导出到多种运行目标。

[![npm](https://img.shields.io/npm/v/rosetack?style=for-the-badge&color=CB3837&labelColor=000000&logo=npm&logoColor=white)](https://www.npmjs.com/package/rosetack) ![Node.js](https://img.shields.io/badge/Node.js-runtime-339933?style=for-the-badge&logo=node.js&logoColor=white&labelColor=000000) ![TypeScript](https://img.shields.io/badge/TypeScript-language-3178C6?style=for-the-badge&logo=typescript&logoColor=white&labelColor=000000) ![Go](https://img.shields.io/badge/Go-single%20binary-00ADD8?style=for-the-badge&logo=go&logoColor=white&labelColor=000000) ![Web](https://img.shields.io/badge/Web-SSR-097FEB?style=for-the-badge&logo=html5&logoColor=white&labelColor=000000) ![Edge](https://img.shields.io/badge/Edge-runtime-654FF0?style=for-the-badge&logo=cloudflare&logoColor=white&labelColor=000000) [![License](https://img.shields.io/github/license/xdunli/rosetack?style=for-the-badge&color=3DA639&labelColor=000000)](https://github.com/xdunli/rosetack/blob/main/LICENSE)

**[GitHub](https://github.com/xdunli/rosetack)** &nbsp;·&nbsp; **[项目简介](#项目简介)** &nbsp;·&nbsp; **[设计模型](#设计模型)** &nbsp;·&nbsp; **[页面生命周期](#页面生命周期)** &nbsp;·&nbsp; **[快速开始](#快速开始)** &nbsp;·&nbsp; **[English](README.md)** &nbsp;·&nbsp; **简体中文**

</div>

<br>

<div align="center">

![RoseTack 示例应用首页](assets/home-desktop.png)

</div>

<br>

## 项目简介

RoseTack 把页面拆成可编译的渲染函数、状态快照和更新闭包。请求到达时，服务端直接写出完整文档；浏览器收到后只把事件与信号绑定到已有节点，不重建页面，也不重放一次渲染。

这份 README 围绕内核展开：单请求文档、零水合恢复、编译期响应式、流式 SSR、零 JavaScript 页面、预取、服务端动作、中间件、ISR、缓存、安全响应头、后量子信封与多运行时。RoseUI 自绘引擎是附加能力，放在最后单独说明。

## 设计模型

<p align="center"><img src="assets/build-report.png" alt="RoseTack 构建输出" width="760"><br><sub>构建输出中的逐路由判定报告</sub></p>

RoseTack 把“页面”拆成四种可编译的对象：

| 对象 | 来源 | 构建期产物 | 运行时职责 |
|------|------|------------|------------|
| 路由 | `src/pages/` | 路由表、预渲染规则、动态段 | 选择要渲染的页面 |
| 组件 | `.rose` 文件 | 服务端渲染函数、客户端路由渲染函数 | 输出 HTML 与更新逻辑 |
| 状态 | `$state` / `$data` | 状态快照与信号初始化代码 | 保存页面数据，通知订阅节点 |
| 动作 | 导出的 `async function` | 仅进入服务端包的处理器 | 接收请求，返回增量状态 |

传统 SSR 通常把客户端应用整体发送到浏览器，再执行一次渲染去匹配服务端 HTML。RoseTack 不生成这层重复工作：服务端输出 HTML 时同时写入标记，浏览器只需把标记绑定到已有节点与更新闭包。

一条最小的响应式链路是：

```text
组件源码
  -> 编译器识别表达式与事件
  -> SSR 渲染函数输出带标记的 HTML
  -> 客户端得到状态快照与更新闭包
  -> wire() 绑定 DOM
  -> 事件修改信号
  -> 订阅该信号的标记节点更新
```

这条链路决定了后续所有能力：没有虚拟 DOM，没有整树 diff，也没有等待客户端接管页面的水合阶段。

## 页面生命周期

一个 RoseTack 页面经历四个阶段：

1. **构建期**：扫描路由和组件，编译服务端与客户端函数，生成状态脚本、样式、预压缩文件和安全响应头。
2. **请求期**：Node.js 或 Edge 运行服务端渲染函数；`$data` 的结果进入第一份响应；中间件可短路请求或写入上下文。
3. **采用期**：浏览器解析文档，`wire()` 绑定已有节点，不重建 DOM；`onMount` 在绑定完成后执行。
4. **交互期**：事件调用本地更新闭包或服务端动作；导航从预取缓存取渲染结果；离开路由时执行清理。

```rose
<script>
  let name = $state('Rose');
  let greeting = $data(async () => `hello, ${name()}`);

  onMount(() => {
    console.log('route wired');
  });

  onCleanup(() => {
    console.log('route disposed');
  });
</script>

<h1>{greeting()}</h1>
<input value={name()} on:input={(e) => name(e.target.value)} />
```

## 单请求页面

默认的 `inline` 模式把样式、状态、路由表与客户端运行时内联进文档。首屏不需要额外的 JavaScript 或 CSS 请求；页面越大，这份文档越大，但网络往返保持不变。

文档里包含：

- 服务端已经渲染好的 `#app` 内容；
- `#__rosetack_state`，当前路由的状态快照；
- 内联 `<style>`，来自布局链与页面链的组件样式；
- 内联模块脚本，包含恢复逻辑、更新闭包、路由表和动作调用器；
- 基于脚本字节计算出的 CSP 哈希。

大型应用可以给根布局导出 `bundle`，改变打包方式：

```rose
<script>
  export const bundle = 'split';
</script>
```

支持的模式：

| 模式 | 行为 | 适用 |
|------|------|------|
| `inline` | 所有路由与运行时进入每份文档 | 中小型应用，严格单请求 |
| `split` | 稳定入口加内容哈希的路由块 | 路由多、首屏体积敏感 |
| `sliced` | 内联运行时与当前路由链，其余路由共享导航块 | 需要单请求起点又要控制总量 |

`split` 与 `sliced` 会引入按需请求；这是为了缩小文档而做的明确交换，不改变零水合语义。

<div align="center">

![同一份示例文档在窄屏下的首屏](assets/home-mobile.png)

</div>

## 零水合恢复

服务端渲染时，每个动态片段都会写入注释标记。浏览器端的 `wire()` 找到这些标记，把相邻 DOM 节点交给对应的更新闭包，并绑定事件代理。

```text
服务端：表达式 -> 标记 + 已渲染值
浏览器：标记 -> 节点 + 更新闭包
```

因此：

- 页面节点不被 `innerHTML` 重建；
- `$data` 的结果不通过第二次渲染恢复；
- 状态只作为信号初值注入；
- 事件只触发订阅该信号的标记；
- 首屏像素与服务端输出一致。

这条约束由测试直接验证：比较浏览器采用后的 DOM 与服务端文档片段，确认内容一致、节点身份保留。浏览器专用代码必须放进 `onMount`，否则服务端渲染阶段会缺少对应环境。

示例应用的 About 页展示了零水合采用后的状态恢复、`$data` 计数、`onMount` 心跳、嵌套布局与作用域样式：

<div align="center">

![About 页面中的状态、生命周期与响应式更新](assets/about-interactions.png)

</div>

## 编译期响应式

<p align="center"><img src="assets/about-interactions.png" alt="编译期响应式示例" width="760"><br><sub>状态更新只触达订阅节点</sub></p>

模板里的 `{expr}`、`attr={expr}`、`{#if}` 和 `{#each}` 都会在构建期转换成更新闭包。编译器知道每个表达式读取哪些状态，因此事件发生时只通知相关订阅者。

```rose
<script>
  let count = $state(0);
  let doubled = () => count() * 2;
</script>

<button on:click={() => count(count() + 1)}>加到 {count()}</button>
<p>两倍：{doubled()}</p>
```

点击按钮只更新按钮文本和段落文本。`doubled` 依赖 `count`，所以也被编译器纳入同一条依赖链；无关节点不参与更新。

RoseTack 没有虚拟 DOM，也没有用于全树比较的调度器。运行时只维护：

- 信号表；
- 每个信号的订阅者；
- 标记到更新闭包的映射；
- 当前渲染作用域与清理函数。

## 路由与布局

<p align="center"><img src="assets/blog-param.png" alt="参数路由" width="760"><br><sub>动态路径参数在进入渲染前写入状态</sub></p>

路由来自文件系统：

```text
src/pages/
├── _layout.rose
├── _middleware.rose
├── index.rose                  -> /
├── about.rose                  -> /about
├── blog/[id].rose              -> /blog/:id
└── api/hello.rose              -> /api/hello
```

`_layout.rose` 用 `<slot />` 包裹子页面，布局链中的 `<head>` 块按页面优先合并，组件样式也会在构建期汇总到文档里。

动态段可以直接渲染，也可以预渲染：

```rose
<script>
  export const params = { id: ['1', '2', '3'] };
  let id = $state('1');
</script>

<p>当前文章：{id()}</p>
```

`params` 让构建期为列出的值生成静态文档；未列出的值仍可由 Node.js 或 Edge 动态渲染。

<div align="center">

![嵌套布局与动态片段的运行结果](assets/nested-layout.png)

</div>

## 数据获取与状态

`$state` 保存客户端可更新状态，`$data` 保存服务端解析结果。两者都会进入状态快照，但职责不同：

```rose
<script>
  let query = $state('');
  let posts = $data(async () => {
    const r = await fetch(`/api/posts?q=${encodeURIComponent(query())}`);
    return r.json();
  });
</script>

<input value={query()} on:input={(e) => query(e.target.value)} />
{#each posts().posts as post}
  <article>{post.title}</article>
{/each}
```

同一请求内的 `$data` 会被去重并序列化到第一份文档；客户端导航时重新执行数据函数，但不会发起额外请求去取得已经随路由代码下发的数据。

`refresh()` 可以重新运行当前路由的 `$data`，并用返回的状态补丁更新页面，不触发导航或滚动跳动。

更多状态导出：

- `let theme = $persist('light')` 让某个状态在浏览器本地持久化；
- `$setState('key', value)` 用名字更新信号，适合组件边界外的调用；
- `$store()` 提供服务器端共享存储，仅在动态运行时使用。

<div align="center">

![本地持久化状态在页面中的表现](assets/persist-demo.png)

</div>

## 交互与服务端动作

<p align="center"><img src="assets/sign-route.png" alt="动态交互页面" width="760"><br><sub>动态路由中的表单、状态与服务端动作</sub></p>

任何导出的 `async function` 都是服务端动作。它不会进入客户端包，浏览器只得到一个按名字调用的代理。

```rose
<script>
  export const store = { likes: 0 };

  export async function like() {
    store.likes += 1;
    return { likes: store.likes };
  }

  let likes = $state(store.likes);
</script>

<button on:click={like}>🌹 {likes()}</button>
```

点击时客户端提交一次请求，服务端运行 `like()`，返回状态补丁，客户端把补丁应用到已有 DOM。页面不刷新，URL 不变，只有订阅 `likes` 的节点更新。

动作还可以返回增量结构：

- `$append(row)`：追加列表项；
- `$prepend(row)`：前置列表项；
- `$merge({ ... })`：合并状态补丁。

业务错误用 `ActionError` 抛出：

```rose
<script>
  export async function save(form) {
    const title = String(form.get('title') ?? '').trim();
    if (!title) throw new ActionError('标题不能为空', 422, 'title');
    return { title };
  }
</script>
```

`$actionError()` 读取错误状态，`{#boundary}` 可以把错误限制在局部 UI。页面还可以导出 `beforeAction(name, form)` 作为动作前置守卫。

## 表单与渐进增强

<p align="center"><img src="assets/search-route.png" alt="原生表单驱动的搜索路由" width="760"><br><sub>原生 GET 表单在没有 JavaScript 时也能工作</sub></p>

表单有两条路径，使用同一份服务端动作：

```rose
<script>
  export const messages = [];

  export async function action(form) {
    const text = String(form.get('text') ?? '').trim();
    if (text) messages.unshift(text);
    return { messages: [...messages] };
  }
</script>

<form method="POST">
  <input name="text" required>
  <button type="submit">发送</button>
</form>
```

没有 JavaScript 时，浏览器执行原生 POST，服务器运行 `action(form)` 并返回完整页面；有 JavaScript 时，脚本拦截提交，执行一次 `fetch`，然后原位采用响应。两条路径共享服务端逻辑，但客户端路径不重载文档。

`<form on:submit={fn}>` 是零请求的纯客户端路径：动作留在客户端，只更新 `$state`，不发网络请求。

## API 路由

`src/pages/api/` 下的文件按 HTTP 方法导出处理器：

```rose
<script>
  export const prerender = true;

  export function GET() {
    return { hello: 'RoseTack' };
  }

  export async function POST(req) {
    const form = await req.formData();
    return { hello: String(form.get('name') ?? 'world') };
  }
</script>
```

返回值可以是普通对象、标准 `Response`，或者空值表示 `204`。`/api` 命名空间始终返回 JSON：未知路径得到 JSON 404，不支持的方法得到带 `Allow` 的 405，不会被 HTML 回退吞掉。

`prerender = true` 会把 `GET` 结果烘焙到 `dist/api/<route>.json`，Go 单二进制可以直接提供这些只读 API。动态 API 在 Node.js 与 Edge 上运行。

<div align="center">

![烘焙后的 API 路由返回 JSON 响应](assets/api-json.png)

</div>

## 流式 SSR 与错误边界

<p align="center"><img src="assets/error-boundary.png" alt="错误边界渲染的 500 页面" width="760"><br><sub>路由失败时由 500 页面接管，其余路由继续服务</sub></p>

动态路由默认流式输出：

```text
文档外壳 -> 路由内容 -> 状态脚本与客户端运行时 -> </html>
```

这让首字节不必等待 `$data`。已知会失败的路由走缓冲路径，以免 shell 已经写出后无法改状态码。页面也可以显式导出 `buffer = true` 退出流式路径。

组件级边界写在模板里：

```rose
{#boundary}
  <Weather />
{/boundary}
```

边界内抛错时，只替换这一段内容；路由级错误由 `pages/500.rose` 接管。`pages/404.rose` 处理未知路径。两种错误页在服务端和客户端导航中保持一致。

## 零 JavaScript 页面

编译器会分析整条页面链：页面自身、布局、导入组件。只要发现事件绑定、`<form>`、`onMount` / `onCleanup`、`refresh()`、`$action`、`$setState` 或服务端动作，就判断该路由需要客户端运行时。

纯内容路由自动变成零 JavaScript 文档：没有脚本标签，没有状态脚本，没有水合代码。示例中的 `/garden`、`/blog/:id`、`/fresh` 与本地化页面都属于这种文档。

<div align="center">

![零 JavaScript 内容页](assets/zero-js-garden.png)

</div>

导出可以覆盖判断：

```rose
<script>
  export const csr = false;
</script>
```

`csr = false` 是断言：如果链上出现任何需要客户端的结构，构建会失败并指出原因。`csr = true` 则强制保留运行时。

构建会输出逐路由报告，说明每个路由得到客户端 JavaScript 的原因。对于零 JavaScript 文档中的内联 `onclick=`、`javascript:` URL、`eval` 和浏览器专用全局名，构建会给出警告，避免“看起来能点、实际没有运行时”的页面。

## 预取与导航

<p align="center"><img src="assets/search-route.png" alt="动态查询路由" width="760"><br><sub>查询参数进入渲染，导航仍可采用整页预取结果</sub></p>

RoseTack 预取的是完整渲染，而不是数据。悬停、聚焦、触摸或进入视口的链接会在隔离信号映射中执行目标路由渲染，点击时直接采用缓存中的 HTML 与更新闭包。

根布局配置策略：

```rose
<script>
  export const prefetch = 'all';
</script>
```

可选值：

| 值 | 行为 |
|----|------|
| `off` | 不预取 |
| `hover` | 悬停、聚焦、触摸触发 |
| `viewport` | 进入视口且浏览器空闲时触发 |
| `all` | 两种触发都启用 |

预取队列最多保留少量等待渲染，缓存按插入顺序淘汰最旧条目；`navigator.connection.saveData` 与 `2g` / `slow-2g` 网络会关闭预取。`window.__rosetack.prefetch()` 可以看到命中数、等待数与当前策略。

客户端导航使用 `document.startViewTransition`，默认产生轻量淡入淡出；系统开启减少动画时自动降级。浏览器不支持时按普通导航处理。

## 组件、样式与生命周期

组件从 `.rose` 文件导入，服务端与客户端各自编译对应版本：

```rose
<script>
  import Card from '../components/Card.rose';
</script>

<Card title="Rose">
  <p>内容通过 slot 传入</p>
</Card>
```

组件里的 `<style>` 在构建期按组件作用域重写选择器，并合并进文档：

```rose
<style>
  .card { color: #96274f; }
</style>

<div class="card">Rose</div>
```

`@media` 与 `@supports` 会递归处理；`@keyframes` 保持全局，因为动画名本身已经是命名空间。

<div align="center">

![组件作用域样式在示例应用中的渲染](assets/scoped-styles.png)

</div>

组件生命周期：

```rose
<script>
  onMount(() => {
    const id = setInterval(() => tick(tick() + 1), 1000);
    onCleanup(() => clearInterval(id));
  });

  let tick = $state(0);
</script>
```

`onMount` 在采用、导航、预取缓存绘制和动作采用之后都会执行；`onCleanup` 在离开路由或替换作用域时执行，防止定时器与订阅泄漏。

## 中间件与请求上下文

<p align="center"><img src="assets/middleware-redirect.png" alt="中间件重定向响应头" width="760"><br><sub>受保护路由在生产服务器返回 302 与 Location</sub></p>

`src/pages/_middleware.rose` 在路由前运行：

```rose
<script>
  export async function handle(request) {
    const { pathname } = new URL(request.url);
    const session = request.headers.get('cookie')?.match(/(?:^;\s*)session=([^;]+)/)?.[1];

    if (pathname === '/admin' && !session) {
      return new Response(null, { status: 302, headers: { location: '/sign' } });
    }

    getContext().user = session ? { name: session } : null;
  }
</script>
```

返回 `Response` 会短路请求；返回空值则继续。`getContext()` 中的值会进入 `$data`、服务端动作和 API 处理器。读取上下文的路由会被编译器标记为动态，不参与烘焙，避免把用户相关内容写入静态文件。

服务器还提供：

- `$cookies(request)`：解析请求 Cookie；
- `$sessionCookie(name, value)`：生成带安全默认值的 Set-Cookie；
- `$store()`：请求间的服务端共享状态；
- `bestLocale(acceptLanguage)`：语言协商辅助函数。

## ISR 与缓存

`export const revalidate = N` 给烘焙路由设置新鲜窗口：

```rose
<script>
  export const revalidate = 60;
  export const renders = { n: 0 };

  let stamp = $data(async () => {
    renders.n += 1;
    return `render #${renders.n}`;
  });
</script>

<p>这份文档是 {stamp()}</p>
```

窗口内直接读盘；过期后的第一个请求立即返回旧文档，同时后台重新渲染并替换文件；失败则保留上一份。对应响应的 `Cache-Control` 是 `public, max-age=0, stale-while-revalidate=N`。

<div align="center">

![ISR 页面的烘焙时间与后台刷新](assets/isr-fresh.png)

</div>

Node 服务器对静态文件与动态文档都会计算弱 ETag，并处理 `If-None-Match` 与 `304`。`Vary` 会把 `Accept-Encoding` 与应用声明的维度合并，避免压缩版本和语言版本串味。

构建期会为文本文件生成 `.br` 文件；Go 二进制把这些字节嵌入，直接按请求协商提供 Brotli、gzip 或原始内容，不需要首次请求时压缩。

## 国际化

`src/locales/` 下的每个 JSON 文件都是一种语言：

```json
{
  "about.heading": "This page speaks your language",
  "about.plural": "{count} messages"
}
```

路由中的 `[lang]` 段选择字典：

```rose
<script>
  export const params = { lang: ['en', 'zh'] };
  let lang = $state('en');

  $t('about.heading');
</script>
```

字典会随客户端路由表一起下发，切换语言是客户端导航，不需要重新下载语言包。未知语言返回 404，不为不存在的语言生成 fallback 页面。

<div align="center">

![同一路由的英文与中文页面](assets/i18n-bilingual.png)

</div>

中间件可以基于 `Accept-Language` 重定向：

```rose
const best = bestLocale(request.headers.get('accept-language'));
if (pathname === '/about' && best) {
  return new Response(null, {
    status: 302,
    headers: { location: `/${best}/about`, vary: 'Accept-Language' },
  });
}
```

`bestLocale` 只返回真实偏好，不把通配符当作用户选择。

## 安全响应头

<p align="center"><img src="assets/response-headers.png" alt="CSP 与响应头" width="760"><br><sub>生产服务器实际返回的安全响应头</sub></p>

<p align="center"><img src="assets/security-thorn.png" alt="严格 CSP 的零脚本页面" width="760"><br><sub>per-route CSP 下的零 JavaScript 页面</sub></p>

每个带内联脚本的文档都需要允许这段脚本执行的 CSP。RoseTack 用实际写入的字节计算 `sha256`，不依赖模板字符串或人工维护的哈希；测试会重新读取真实响应并校验。

路由可以声明额外响应头：

```rose
<script>
  export const headers = {
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    'x-robots-tag': 'noindex',
  };
</script>
```

配置按“框架默认值在前、路由声明在后”合并，HTTP 头名统一小写。 assets 不携带页面 CSP，304 响应保留同一组头。

如果 CDN 或 WAF 会改写文档，使哈希失效，可以改用 nonce：

```rose
<script>
  export const csp = { nonce: true };
</script>
```

该路由会变为动态渲染，因为 nonce 必须按请求生成。

Node 服务、Edge 适配器和 Go 二进制都读取同一份构建期头配置。CSRF 守卫在中间件之前检查状态变更请求的来源；浏览器发起的跨域 POST 会被拒绝。

## 后量子密码

`rosetack/pqc` 用带版本号、可迁移的信封来加密应用数据和签名产物。三种模式共用一种格式：

| 模式 | KEM | 签名 |
| --- | --- | --- |
| `classic` | X25519 | Ed25519 |
| `hybrid` | X25519 + ML-KEM-768 | Ed25519 + ML-DSA-65 |
| `pqc` | ML-KEM-768 | ML-DSA-65 |

`classic` 用来读取迁移前写入的旧数据；`hybrid` 同时保留经典算法和后量子算法；`pqc` 是迁移完成后的目标。新密钥默认使用 `hybrid`。

```ts
import { generateKeyPair, publicKey, seal, open, migrateSealed } from 'rosetack/pqc';

const current = generateKeyPair('kem', 'hybrid');
const share = publicKey(current);
const row = seal(JSON.stringify({ sub: 'u_1' }), share);
const payload = JSON.parse(open(row, current).toString());

const next = generateKeyPair('kem', 'pqc');
const rotated = migrateSealed(row, current, next);
```

信封是自描述 JSON（`v`、`type`、`mode`、`alg`、`kid`）。`kid` 用来选对密钥；`open` 把信封头作为 AES-GCM AAD 校验，密钥不匹配或 tag 被篡改都会拒绝。`secretKey` 不要写进信封，也不要打进日志。

```ts
const signer = generateKeyPair('sign', 'hybrid');
const signature = sign('release-notes', signer);
verify('release-notes', signature, publicKey(signer)); // true
```

部署脚本可以直接调用：

```bash
rosetack pqc keygen --kind kem --mode hybrid --out kem.json
rosetack pqc pub --key kem.json --out kem.pub.json
rosetack pqc seal --key kem.pub.json --in payload.bin --out payload.rtpq.json
rosetack pqc open --key kem.json --in payload.rtpq.json --out payload.bin
rosetack pqc migrate --key kem.json --to-key next.pub.json --in payload.rtpq.json --out payload.next.json
```

`migrate` 会先解密旧信封，再用新密钥重新加密，不会复用旧 KEM 密文。默认拒绝降级（`pqc` 到 `classic`），只有显式传入 `--allow-downgrade` 才会执行。签名迁移会先验证旧签名，再对同一份字节重新签名。

模块使用 FIPS 203/204 参数集，不改框架版本号，也不改变现有的 HMAC 会话格式。已有 Cookie 继续可用，应用可以自行决定什么时候开始签发后量子信封。

## 构建模式

`inline` 是默认模式：所有路由和运行时内联进文档。`split` 把客户端包拆成稳定入口与内容哈希代码块；`sliced` 内联运行时加当前路由链，其他路由块按需加载。

根布局 declare 的模式作用于整个应用：

```rose
<script>
  export const bundle = 'split';
</script>
```

`split` 模式下：

- 文档引用 `/client.js`，不再内联完整应用；
- 每个路由模块生成一个内容哈希块；
- 导航和预取会加载目标路由块；
- 首屏需要额外请求，但文档不再随路由数线性增长。

## 运行时与部署

| 入口 | 适用场景 | 关键性质 |
|------|----------|----------|
| `npm run dev` | 本地开发 | 文件监听、即时重建 |
| `npm run build` | 生成产物 | 预渲染、预压缩、头配置 |
| `npm run preview` | 预览构建产物 | 与生产接近的读取路径 |
| `npm run serve` | Node.js 生产 | 多进程、超时、优雅退出 |
| `rosetack/edge` | Edge 运行时 | Web 标准 `fetch` handler |
| `npm run build:go` | 单二进制 | 嵌入静态站点与预压缩字节 |
| 静态托管 | CDN 或对象存储 | 仅文档、资源和预压缩文件 |

`serve` 使用 `cluster` 按 CPU 数启动工作进程，设置请求头和 keep-alive 超时，限制请求体大小，并在收到退出信号时完成在途请求后关闭。

Go 单二进制提供：

- 嵌入的静态站点；
- Brotli / gzip 协商与 304；
- `/metrics` 的 Prometheus 文本输出；
- 访问日志；
- 动态请求代理。

设置 `UPSTREAM` 后，静态二进制把无法自行处理的请求转发给 Node.js：

```bash
UPSTREAM=http://dynamic:3000 ./rosetack-server
```

没有 `UPSTREAM` 时，它是纯静态服务：POST 返回 405，未烘焙的 API 返回 JSON 404。

`deploy/` 目录提供 Cloudflare、Netlify、Fly.io、Docker Compose 与 Kubernetes 配置。静态层和动态层可以分开部署，也可以由 `UPSTREAM` 接成混合模式。

## 插件与配置

`rosetack.config.js` 的插件提供源码级转换钩子：

```js
export default [
  {
    name: 'thorn',
    capabilities: ['compiler:transform'],
    transform(code, filePath) {
      return code.replaceAll('@thorn', '🌹');
    },
  },
];
```

`transform` 在任何解析之前运行，宏、模板扩展、条件包含都可以在这一层完成。同步或异步返回值都支持；抛错时构建会点名插件和文件。插件还可以声明 `onRequest` / `onResponse` 等运行时钩子，这类插件才会进入服务器包。

插件默认最小权限：在 `capabilities` 中声明所需能力（`fs:read`、`fs:write`、`net`、`compiler:transform`、`hooks:build`、`hooks:serve`、`hooks:request`），框架只暴露对应 API - 详见 [docs/plugin-capabilities.md](docs/plugin-capabilities.md)。

配置文件也承载构建选项：

```js
export default {
  i18n: { preload: ['en', 'zh'] },
  brotli: { quality: 10 },
  viewport: 'width=device-width, initial-scale=1, viewport-fit=cover',
};
```

`brotli.quality` 默认是最高质量，因为静态文件只压缩一次；大型站点可以下调质量来缩短构建时间。

## 编译器诊断

<p align="center"><img src="assets/compiler-diagnostics.png" alt="编译器测试输出" width="760"><br><sub>编译器流水线的真实测试输出</sub></p>

编译失败会返回结构化信息：

```json
{
  "code": "E-TEMPLATE",
  "file": "src/pages/index.rose",
  "line": 12,
  "message": "unclosed tag",
  "hint": "close the <div> before the script block"
}
```

使用 `rosetack build --json` 可以直接读取这种结构；普通输出会打印同一信息、提示、源码摘录和 `file:line` 定位。

常见代码：

| 代码 | 含义 |
|------|------|
| `E-IMPORT` | 无法解析 `.rose` 导入 |
| `E-PLUGIN` | 插件钩子抛错，或调用了未声明的能力 |
| `E-NODE-ONLY` | 页面或组件导入了服务端专用模块 |
| `E-EXPORT` | 路由导出值非法 |
| `E-TEMPLATE` | 标签未闭合或 slot 位置错误 |
| `E-ROUTE` | 未找到页面 |
| `E-INTERNAL` | 安装或内部处理问题 |
| `E-UNKNOWN` | 非编译器错误，需要普通输出查看堆栈 |

构建期还会检查客户端包中的命名冲突：与运行时导出同名的局部变量会让包自引用，因此会被点名要求重命名。

## 开发观测与基准

<p align="center"><img src="assets/benchmark-output.png" alt="性能基准输出" width="760"><br><sub>npm run benchmark 的真实输出节选</sub></p>

浏览器里暴露 `window.__rosetack`：

```js
window.__rosetack.state();
window.__rosetack.prefetch();
```

`state()` 返回当前信号状态，`prefetch()` 返回缓存数、等待数、模式和网络判断。`devtools/` 目录提供对应的浏览器面板资源。

```bash
npm run benchmark
```

基准输出包括：

- 首页与零 JavaScript 页面的原始和 gzip 体积；
- 单页 SSR 吞吐；
- 大量路由和组件下的构建与渲染表现；
- `inline`、`split`、`sliced` 三种模式的差异；
- 零 JavaScript 路由的脚本标签数量。

这些数字应在目标机器上重新运行，不作为固定承诺。

## 桌面壳里的文件系统

桌面壳对 `fs-*` 能力失败时会给原因码：`{ error: 'notfound' | 'permission' |
'outside-root' | 'io' }`。`rosetack/workspace` 把它翻译成 File System Access
API 约定的错误名，业务代码才能分清「文件没了」和「目录权限失效」：

```ts
import { workspaceFS } from 'rosetack/workspace';
const ws = workspaceFS();

try { const text = await ws.read('/notes/a.md'); }
catch (err) {
  if (err.name === 'NotFoundError') return create('/notes/a.md');
  if (err.name === 'NotAllowedError') return reauthorize();  // 权限失效，或越出工作区根
  throw err;
}
```

对外只有 `read`、`list`、`stat`、`exists`、`write`、`mkdir`、`rename`、`remove`、
`pickDirectory`、`pickFile`；没有文件系统的目标会答 `NotSupportedError`，绝不会把「读不了」
当成空文件，`exists` 只在「确实不存在」时回 false（权限失效会抛错）。
详见 [docs/workspace.md](docs/workspace.md)。

## RoseUI 自绘引擎

<p align="center"><img src="assets/roseui-typography.png" alt="RoseUI typography scale" width="760"><br><sub>1 · 字体：六级字阶，样张按真实字号绘制</sub></p>
<p align="center"><img src="assets/roseui-palette.png" alt="RoseUI palette" width="760"><br><sub>2 · 配色：16 个颜色槽及其十六进制值</sub></p>
<p align="center"><img src="assets/roseui-buttons.png" alt="RoseUI button variants" width="760"><br><sub>3 · 按钮：8 种变体 × 5 种状态，一行看全</sub></p>
<p align="center"><img src="assets/roseui-inputs.png" alt="RoseUI inputs and selection" width="760"><br><sub>4 · 输入与选择：输入框、开关、滑块、进度、标签页</sub></p>
<p align="center"><img src="assets/roseui-data.png" alt="RoseUI data display" width="760"><br><sub>5 · 数据展示：图表、表格、徽标、头像、图标、图片、分隔线</sub></p>
<p align="center"><img src="assets/roseui-containers.png" alt="RoseUI containers and layout" width="760"><br><sub>6 · 容器与布局：行、列、堆叠、网格、列表、卡片、脚手架、顶栏、菜单、对话框</sub></p>
<p align="center"><img src="assets/roseui-feedback.png" alt="RoseUI feedback and overlay" width="760"><br><sub>7 · 反馈与浮层：提示、菜单、对话框</sub></p>

RoseUI 是仓库内的附加子系统：一套统一的显示列表引擎。它把 28 个控件、16 种颜色槽和 5 种状态编译成同一份二进制帧，再由各端壳解码绘制。

支持的目标包括 Web、Android、iOS、macOS、Linux、Windows、HarmonyOS、HarmonyOS PC、微信 / 支付宝 / QQ 小程序与通用桌面壳。全控件预览按多个断点生成，宽屏并排、窄屏换行，交互与滚动结果保持字节一致。

```bash
npm run roseui -- --scene showcase --target web --out .roseui --json
npm run roseui -- --scene showcase --target all --out .roseui --json
```

常用参数：

| 参数 | 说明 |
|------|------|
| `--theme light\|dark\|harmony` | 选择主题 |
| `--target <目标>\|all` | 选择输出目标 |
| `--width <像素>` / `--height <像素>` | 选择主帧宽度 / 设置标称帧高（断点由 showcaseBreakpoints 固定） |
| `--scene showcase\|gallery` | 选择预览场景 |
| `--build` | 在 SDK 可用时继续构建原生端壳 |

RoseUI 不替代 Web 页面内核；它解决的是“一套控件定义同时落到多端自绘”的问题。

## 快速开始

```bash
npm ci
npm run dev
```

打开终端输出的本地地址即可查看示例应用。

```bash
npm run build
npm run preview
npm run serve
```

常用命令：

| 命令 | 作用 |
|------|------|
| `npm run dev` | 开发服务器与热更新 |
| `npm run build` | 构建示例应用 |
| `npm run preview` | 预览构建产物 |
| `npm run serve` | 生产模式运行构建产物 |
| `npm run build:go` | 构建 Go 单二进制 |
| `npm run roseui` | 生成 RoseUI 场景与端壳 |
| `npm run benchmark` | 运行体积与吞吐基准 |
| `npm run test:all` | 运行所有测试套件 |

## 目录结构

```text
rosetack/
├── example/                    # 示例应用
│   ├── public/                 # 静态资源
│   ├── src/pages/              # 路由、布局、中间件、API
│   └── src/components/         # 复用组件
├── src/compiler/               # 模板编译、路由分析、错误诊断
├── src/cli/                    # dev / build / preview / serve / export
├── src/runtime/                # 客户端信号、DOM 绑定与恢复逻辑
├── src/roseui/                 # 自绘显示列表引擎与端壳
├── src/pqc/                    # 后量子信封、签名与迁移
├── deploy/                     # Cloudflare、Netlify、Fly、Docker、K8s
├── devtools/                   # 浏览器调试面板
├── tests/                      # 编译器、客户端、CLI、Edge、Go、端到端
├── go.mod / main.go            # Go 单二进制服务
└── example/rosetack.config.js    # 插件与构建配置（示例应用）
```

## 测试

<p align="center"><img src="assets/test-output.png" alt="测试输出" width="760"><br><sub>客户端流水线的真实测试输出节选</sub></p>

```bash
npm test
npm run test:all
npm run test:cli
npm run test:e2e
npm run test:edge
npm run test:go
npm run test:roseui
npm run test:roseui:runtime
npm run test:pqc
```

`test:all` 会依次运行构建、客户端、CLI、导出、Edge、Go、打包、resilience、dev ALS、RoseUI 与后量子套件，并以首个失败决定退出码。每个套件独立启动自己的服务器和临时目录，避免共享状态掩盖问题。

## 许可

MIT，详见 [LICENSE](LICENSE)。
