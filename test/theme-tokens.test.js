"use strict";

/**
 * 主题令牌一致性测试（judge 判据 6「过期项要有醒目标记」的回归锁）
 *
 * 背景：`--danger-text` 原先只在 `:root` 与 `:root[data-theme="dark"]` 定义，
 * 漏在 `@media (prefers-color-scheme: dark) :root:not([data-theme])` 块里。
 * 未手动选择主题、但系统是深色的用户会命中该分支，`--danger-text` 回退成亮色值
 * `#b42328`，在 `#462b31` 的过期底色上对比度只有 1.95:1（WCAG AA 要求 4.5:1），
 * 过期标记的文字实际不可读。
 *
 * 这里锁住「与配色相关的令牌必须在三个入口都齐全」：
 *   - :root                                （亮色默认）
 *   - :root[data-theme="dark"]             （手动深色，优先级最高）
 *   - @media (prefers-color-scheme: dark)  （系统深色，未手动选择时生效）
 * `--radius` 与配色无关，只定义一次即可，不在断言范围内。
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "..", "style.css"), "utf8");

/** 与配色相关的令牌：三个入口都必须定义 */
const THEME_TOKENS = [
  "--bg",
  "--bg-accent",
  "--card-bg",
  "--primary",
  "--primary-hover",
  "--text",
  "--text-muted",
  "--border",
  "--danger",
  "--danger-bg",
  "--danger-text",
  "--focus-ring",
  "--shadow",
];

/** 取选择器对应的声明块。这几个块内部都没有嵌套规则，取到第一个 } 即可。 */
function blockOf(pattern, label) {
  const m = css.match(pattern);
  assert.ok(m, `style.css 里找不到配色块：${label}`);
  return m[1];
}

const blocks = {
  ":root": blockOf(/^:root\s*\{([^}]*)\}/m, ":root"),
  ':root[data-theme="dark"]': blockOf(
    /:root\[data-theme="dark"\]\s*\{([^}]*)\}/,
    ':root[data-theme="dark"]',
  ),
  "@media (prefers-color-scheme: dark)": blockOf(
    /:root:not\(\[data-theme\]\)\s*\{([^}]*)\}/,
    "@media (prefers-color-scheme: dark) :root:not([data-theme])",
  ),
};

function valueOf(body, token) {
  const m = body.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
  return m ? m[1].trim() : undefined;
}

test("三个配色入口都定义了全部主题令牌", () => {
  for (const [name, body] of Object.entries(blocks)) {
    const missing = THEME_TOKENS.filter((token) => valueOf(body, token) === undefined);
    assert.deepEqual(missing, [], `${name} 缺少令牌：${missing.join(", ")}`);
  }
});

test("--danger-text 在深色入口不复用亮色值", () => {
  const light = valueOf(blocks[":root"], "--danger-text");
  const manualDark = valueOf(blocks[':root[data-theme="dark"]'], "--danger-text");
  const systemDark = valueOf(blocks["@media (prefers-color-scheme: dark)"], "--danger-text");

  assert.ok(light, ":root 必须有 --danger-text");
  assert.ok(manualDark, "手动深色块必须有 --danger-text");
  assert.ok(systemDark, "系统深色块必须有 --danger-text");
  assert.notEqual(systemDark, light, "系统深色入口不应沿用亮色的 --danger-text");
  assert.equal(systemDark, manualDark, "系统深色与手动深色应使用同一个 --danger-text");
});
