# 012 Message bubbles

来源：Vibe Design Tips 第 012 期，https://vibedesign.tips/012-message-bubbles/

## 状态：等待材质选择后实施

技巧要求动手前确认：改造方式（采用 Retrofit：只改气泡的材质与动效，不动输入框、消息菜单、打字指示器与任何图标）与材质。

候选材质：

- Solid（默认，纯色无阴影，最小改动）
- Skeuomorphic（浅色磨砂玻璃 + 微光）
- Aqua（深色渐变 + 立体感）
- Cirrus（毛玻璃 + 天空背景，改动最大）

## 实施位置（待定稿）

- 气泡样式：`src/pages/course-chat.css`（course-chat 消息气泡）、`src/components/chat/chat-panel.css`（聊天面板气泡）。
- 群组、发送/进入/删除动效按技巧第 1、3、4、6 节执行；只动 transform / opacity / filter；尊重 `prefers-reduced-motion`。
- 保持消息数据、组件 props 与加载方式不变。

## 验证

- 在运行中的应用里检查：发送一条、接收一条长回复、从中间删除一条，三种动效在同一材质下连贯；深浅色两套主题下均正常。
