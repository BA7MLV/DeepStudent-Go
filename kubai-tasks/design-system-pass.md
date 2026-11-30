# Note: Design system pass

来源：Kubai 附注（非编号期），https://x.com/Kubai087/status/2123266417671958600

## 目标

审计 CSS 中的裸十六进制色值，把真正的漂移合并到语义令牌；保持现有观感，不改风格。

## 审计结果（约 136 处 hex）

- **刻意固定，不动**：mask 渐变里的 `#000`（`ui/layout.css`、`pages/course-chat.css` 等，规范写法）；播放器视频内嵌控件的 `#fff` / `#000`（`player-enhance.css`，视频画面之上与主题无关）；讲义与 PDF 的纸面白/墨字（`handout-doc.css`、`materials/material-reader.css`，纸面排版色）；库文件缩略图 mock（`pages/library.css`）；Bot 头像的 iOS 灰渐变（`pages/bot.css`，有意为之）；品牌色 `#00aeec`（B 站）、`#1677ff`（antd 链接色）、`#facc15`（荧光笔）；`ui/cascade-menu.css` 的独立明暗调色板与 `cm-debug` 蓝色调试浮层。
- **已令牌化**：闪烁/思考占位（`transitions.css`）、页加载器（`ui/page-loader.css`）各自定义局部变量；`ui/panel.css`、`components/subtitle-danmaku.css` 的注释表明上一轮清理已移除内联 `#888/#999/#1677ff/#e6f4ff`。
- **真漂移（已修）**：`src/components/chat/chat-panel.css` 的 `.chat-ref__img` 占位背景写死 `#fff`，深色模式下聊天引用缩略图后面是整块白色 → 改为 `var(--surface-secondary)`（跟随主题，与既有 18 处用法一致）。
- 其余如设置弹窗 tile 白字（位于内联品牌 tint 上）、滑块白色拇指（注释言明白色圆拇指）、时间戳小签（深底白字）均属刻意设计，保留。

## 改动

- `src/components/chat/chat-panel.css`：1 处，见上。

## 验证

- 深浅色两种模式下查看聊天引用卡片：浅色观感不变；深色下缩略图占位不再是刺眼白块。
