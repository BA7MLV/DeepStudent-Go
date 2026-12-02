# 023 Mobile web pages

来源：Vibe Design Tips 第 023 期，https://vibedesign.tips/023-mobile-web/

## 目标

消除触屏上 Safari 的整块半透明点击高亮，让按压反馈统一由控件的 `:active` 状态提供。

## 检查结果

- `-webkit-tap-highlight-color: transparent` 原先只出现在 `src/cloud/onboarding/onboarding.css`（引导页局部），其余页面在手机上点击仍有灰色高亮块。
- PWA manifest 由 vite-plugin-pwa 在 `vite.config.ts` 生成；`@media (hover: hover)` 已有 6 处使用；底部 Tab 与安全区处理已存在。

## 改动

- `src/theme.css`：`html, body, #root` 基础规则加 `-webkit-tap-highlight-color: transparent`（全局生效）。
- `src/cloud/onboarding/onboarding.css`：移除 `.ob-row` 上重复的局部声明。

## 验证

- 移动端 Safari / Chrome 触屏点击任一控件，不再出现整块灰色高亮；`data-pressed` / `:active` 反馈仍在。
