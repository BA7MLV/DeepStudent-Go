# 007 Type switches

来源：Vibe Design Tips 第 007 期，https://vibedesign.tips/007-type-switches/

## 审查结论：无需改动

审查时误判为「切到 en-US 后 `<html lang>` 不跟随」，核实代码后发现项目已完整实现本期要求：

- `src/i18n/index.ts` 的 `applyLocale()` 在切换时同步 `document.documentElement.lang` 与 `dir`；`src/i18n/settings.ts` 的 `startLocaleSync()` 在 boot 时即调用，并在 `uiLanguage` 变化与浏览器 `languagechange` 时重跑。
- `src/theme.css` 的 `@layer base` 已含 `text-wrap: balance`（标题）/ `text-wrap: pretty`（描述）等渐进增强，并用 `:lang(zh)` / `:not(:lang(zh))` 为中文与英文分别设规则（含 `text-spacing-trim` 等）。
- 该话题在 `docs/typography.md` 有项目自身的记录。

本文件仅作为审查记录，不产生代码改动。
