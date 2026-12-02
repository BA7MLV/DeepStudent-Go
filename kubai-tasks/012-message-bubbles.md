# 012 Message bubbles

来源：Vibe Design Tips 第 012 期，https://vibedesign.tips/012-message-bubbles/

## 决定

- 改造方式：**Retrofit**（只动气泡，不动输入框、消息菜单、打字指示器与任何图标）。
- 材质：**Solid**（默认）。
- 「在产品已有基础上做」：本项目两个聊天（`pages/CourseChat.tsx`、`components/chat/`）的助手回答刻意不挂气泡（正文直接铺在画布上，见 course-chat.css 注释），气泡只有用户一侧药丸，且已是 Solid 材质——纯色、无阴影、走语义令牌（面板 `--default-soft`，课程页 `--surface`，深浅色自适应）。材质不改。

## 逐节落地

- §1 气泡盒 / §2 材质：现有药丸即 Solid，保留；无连续同侧消息分组（每条提问后必跟回答），群组与尾巴规则不适用。
- §3 线程整体移动：行级 `t-msg-enter`（transitions.css #33）已只动 transform/opacity/filter。
- §4 发送（已实施）：新增 `t-bubble-send` —— 药丸本体 scale 0.9→1、380ms、`cubic-bezier(.22,1,.36,1)`，淡入 120ms（32% 处到齐）。选择器 `.chat-msg--user.t-msg-enter .chat-bubble--user` 与 `.course-chat__message--user.t-msg-enter .course-chat__bubble--user`，与 `useMessageEnter` 的「尾部追加才播」同源，历史加载不播；`prefers-reduced-motion` 下关闭。
- §5 长回复开箱/点阵：AI 无气泡、打字指示器不在改造范围——不适用。
- §6 中间删除：项目已有更完整的方案——`useMessageDeletion` 先 popconfirm，再 `prepareMessageDust` 抓帧做粒子消散（`data-dust-surface`），保留不动；不叠加第二套离场动画。
- §7 只动 transform/opacity/filter：满足。

## 改动

- `src/transitions.css`：`--msg-send-pop-ease` 令牌、`@keyframes t-bubble-send`、两条选择器及 reduced-motion 关闭（约 21 行）。

## 验证

- 两个聊天里各发一条消息：药丸上浮淡入的同时轻轻放大进场，一次即摘（历史消息重挂载不重播）。
- 删除一条消息：粒子消散照旧；深浅色两套主题下正常。
