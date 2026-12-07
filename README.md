# 屏幕墙（screen-wall）

Windows 屏幕墙应用：在一个画布上自由编排**视频 / 图片 / 网站**三种组件，开机后全屏播放，托盘常驻。适用于广告机、展厅大屏、信息展示等场景。

## 功能特性

- **三种组件**：视频（循环自动播放，音量开关）、图片、网页（页面缩放 25%–400%）
- **画布编排**：自定义画布分辨率（默认当前屏幕分辨率），组件拖放添加、拖动、缩放、旋转（0/90/180/270 自动吸附）、水平/垂直镜像
- **全屏播放**：启动即全屏播放最近保存的项目，黑底自适应缩放居中
- **托盘常驻**：右键托盘图标打开编辑器 / 浏览器打开或复制局域网编辑地址 / 端口设置 / 显示播放器 / 退出
- **局域网 Web 编辑**：应用启动时自动开启内置 Web 编辑服务（默认端口 `18800`，可在设置修改），同一局域网内通过浏览器即可可视化编排组件、上传图片/视频素材并实时热更新大屏播放器
- **WebSocket 远程切换**：内置 `ws://<局域网IP>:<端口>/ws` 控制接口，供第三方中控/程序获取项目列表、切换播放项目并订阅状态变更事件
- **双缓冲转场动画框架**：内置 11 种 GPU 加速转场（交叉淡入、黑场过渡、四向推入、左右擦除、轻缩放融合、圆形中心扩散等），支持首帧预加载无黑屏切换、视频音量平滑淡出，支持全局默认 / 单项目 / WS 单次指令三级覆盖
- **项目管理**：多项目，保存后立即生效（播放器热更新），下次启动自动加载最近保存的项目

## 下载安装

从 [Releases](../../releases) 下载 `ScreenWall-Setup-x.y.z.exe`，双击一键安装（无需管理员权限）：

- 安装完成后**默认注册开机自启**（可在任务管理器 → 启动应用 中关闭）
- 不会立刻抢占屏幕，登录后自动运行；也可从开始菜单手动启动
- 卸载时自动清理开机自启项

## 开发运行

```bash
npm install
npm start          # 全屏播放器
npm run editor     # 打开编辑器
```

自检命令：

```bash
npm run smoke      # 启动冒烟
npm run verify     # 渲染层功能断言（保存/回读/缩放/比例）
```

## 打包

```bash
npm run dist       # 生成 dist/ScreenWall-Setup-x.y.z.exe
```

## 发布流程

推送 `v*` 格式的 tag，GitHub Actions 会自动运行自检、构建安装包并发布到 Releases：

```bash
git tag v0.1.1
git push origin v0.1.1
```

## WebSocket 远程控制协议

应用启动后自动开放 WebSocket 接口（与 Web 编辑器共用端口，默认 `18800`）：

```text
ws://<主控机局域网IP>:18800/ws
```

所有消息均为 JSON 文本帧，请求支持可选字段 `id` 用于关联响应：

1. **获取项目列表**

```json
// 请求
{ "id": "1", "action": "projects.list" }

// 响应
{
  "type": "response",
  "id": "1",
  "action": "projects.list",
  "ok": true,
  "data": {
    "activeProjectId": "项目UUID",
    "projects": [
      {
        "id": "项目UUID",
        "name": "展厅主屏",
        "canvas": { "width": 1920, "height": 1080 },
        "componentCount": 3,
        "updatedAt": "2026-12-07T03:00:00.000Z",
        "active": true
      }
    ]
  }
}
```

2. **切换项目**（支持按 `projectId` 或按项目 `name` 切换，可选 `transition` 参数按次覆盖转场动画）

```json
// 请求（按 ID）
{ "id": "2", "action": "projects.switch", "projectId": "项目UUID" }

// 按项目名称并指定本次转场动画（可传字符串如 "slide-left" 或对象）
{
  "id": "2",
  "action": "projects.switch",
  "name": "展厅主屏",
  "transition": { "type": "slide-left", "duration": 800 }
}

// 响应
{
  "type": "response",
  "id": "2",
  "action": "projects.switch",
  "ok": true,
  "data": {
    "activeProjectId": "项目UUID",
    "project": { "id": "项目UUID", "name": "展厅主屏", "canvas": { "width": 1920, "height": 1080 }, "componentCount": 3, "updatedAt": "...", "active": true },
    "transition": { "type": "slide-left", "duration": 800, "easing": "cubic-bezier(0.22, 1, 0.36, 1)" }
  }
}
```

3. **其他指令与主动推送**
- `{ "id": "3", "action": "projects.active" }`：获取当前正在播放的项目
- `{ "id": "4", "action": "transitions.list" }`：获取所有内置转场效果及当前全局默认转场
- `{ "id": "5", "action": "ping" }`：应用层心跳检测
- 服务端推送事件：连接成功推送 `connected`；无论通过桌面端、Web 端还是 WS 切换项目，都会向全部已连接客户端推送 `project.changed` 事件（含生效的 `transition` 信息）

## 配置与数据

- 应用配置与项目文件位于 `%APPDATA%\screen-wall`
- 项目保存在 `projects\<id>.json`（画布分辨率 + 组件列表），`settings.json` 记录当前项目与 Web 服务端口（`webPort`），通过局域网 Web 编辑器上传的素材保存在 `media\` 目录
- 组件的媒体源使用本机绝对路径或网址；换机器部署时注意媒体文件路径

## 已知限制

- **网页组件**使用 iframe 内嵌，少数禁止内嵌的站点会显示空白
- **视频解码**走 Chromium 内置能力（H.264/VP9/AV1 等），MKV/HEVC 等格式支持有限

## 目录结构

```
src/
  main.js          主进程：托盘、播放器/编辑器窗口、IPC、内置 Web 服务
  web-server.js    局域网 Web 编辑器 HTTP 服务与素材上传/预览接口
  ws.js            RFC 6455 WebSocket 协议封装（远程项目列表与切换）
  config.js        项目与配置存储
  preload.js       渲染进程 API 桥
  player/          全屏播放器（双缓冲舞台与转场调度）
  editor/          可视化编辑器（桌面端与局域网 Web 共用，含 web-api.js 适配层）
  shared/          共享工具（流媒体 codec、可插拔转场注册框架 transitions.js）
build/
  icon.ico         应用图标
  installer.nsh    安装器：注册/清理开机自启
.github/workflows/
  release.yml      tag 触发的构建发布工作流
```
