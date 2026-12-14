/** Interactive design study: /dy-preview [setup|unknown]. All data is fictional and disposable. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const tabs = ["现场", "找回", "项目", "设置"];
const evidence = {
  label: "原文", title: "跨 Session 授权", ref: "#48 · 用户 · v1",
  text: "先用 people.resourceId(target) 取得资源身份，再交给 people.check。两个 Session 可以有同号的 Conversation。",
  note: "当前路径 · 已由摘要 3 替代 · 原文仍可读",
};
const rerun = {
  label: "原文", title: "回归测试结果", ref: "#74 · 工具结果 · v1",
  text: "plugin-session-authority.test.mjs\n通过：跨 Session、同号 ID 隔离、撤权与重开。",
  note: "当前路径 · 仍在保护区 · 只说明当时的运行结果",
};
const reminder = {
  label: "原文", title: "恢复工作集", ref: "#21 · 用户 · v2",
  text: "恢复预览要同时列出 pendingTasks、queuedInputs 和 pendingRecords。",
  note: "当前路径 · 已移出请求 · 原文仍可读",
};
const clue = {
  label: "线索", title: "同号会话为何串权？", ref: "P4 · 摘要 3",
  text: "用 resourceId 区分不同 Session 内同号的 Conversation。核对授权入口与回归用例。",
  note: "派生线索 · 来源版本匹配 · 仍需核对原文",
};
const raw = [evidence, rerun, reminder];
type Card = typeof evidence & { source?: typeof evidence; action?: "review" | "choose" | "local" };
const project: Card[] = [
  { label: "约定", title: "授权检查先解析资源", ref: "pakka-dynamite · 已确认", text: "先解析资源身份，再核对当前工作树的实现。", note: "来源 #48 · 只对本仓生效", source: evidence },
  { label: "待办", title: "核查恢复预览", ref: "pakka · 待继续", text: "对照当前恢复流程，核查三项未完成工作是否都被展示。", note: "来源 #21 · 仅提示，不自动执行", source: reminder },
  { label: "史册", title: "跨会话授权的修订", ref: "History Book · 第 4 版", text: "修订了同号 Conversation 的检查方法，补入撤权与重开回归。", note: "章节 2 · 补注 1 · 引用 #74", source: rerun },
];
const profiles: Card[] = [
  { label: "推荐", title: "长程开发", ref: "Pakka · 仅已登记目录", text: "固定模型 demo/compact。后台生成，普通水位自动应用，Agent 可主动整理。", note: "每会话每日最多 12 次辅助请求 · 自动记史关", action: "choose" },
  { label: "本地", title: "只索引与主动整理", ref: "Pakka · 仅已登记目录", text: "检索、回读、移出与直接替代可用。后台生成和委托关闭。", note: "无辅助请求 · 主会话仍使用 Pi 模型", action: "local" },
];
const home: Card[] = [
  { label: "已应用", title: "跨 Session 授权", ref: "摘要 3 · #42–61", text: "保留授权决定和成立条件。20 条来源可查。", note: "来源 #48 · 用户 · 版本匹配", source: evidence },
  { label: "等待中", title: "回归测试输出", ref: "移出 · #74", text: "仍在最近的保护区内。离开保护区后，在下一次普通触发时重新检查。", note: "无需操作 · 现在仍以原文参与请求", source: rerun },
  { label: "已移出", title: "恢复预览讨论", ref: "移出 · #21", text: "已落实到项目待办。历史可以回读，移出只影响后续请求。", note: "来源 #21 · 原文保留", source: reminder },
];

export default function preview(pi: ExtensionAPI) {
  pi.registerCommand("dy-preview", {
    description: "Dynamite 界面试作（模拟数据）· setup / unknown",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") return;
      let tab = args.trim() === "setup" ? 3 : 0;
      let pending = args.trim() === "unknown";
      let selectedProfile = tab === 3 ? -1 : 0;
      const selections = [0, 0, 0, 0];
      let query = "", editing = false, notice = "";
      const stack: Card[] = [];
      const search = new Input({ prompt: "搜索  ", placeholder: "路径、标识符或原句" });
      function cards(): Card[] {
        if (tab === 3) return profiles;
        if (tab === 2) return project;
        if (tab === 1) return [...raw, { ...clue, source: evidence }].filter(row =>
          [row.title, row.label, row.text, row.ref].join(" ").toLowerCase().includes(query.toLowerCase()));
        if (!pending) return home;
        return [{ label: "待核对", title: "委托压缩", ref: "请求 comp-17 · #62–68", text: "上次提交后没有收到确认。可以查原回执，核对期间不会重新请求模型。", note: "仅该操作暂停 · 可继续开发", action: "review" }, ...home];
      }
      let tooSmall = false;
      await ctx.ui.custom<void>((tui, th, kb, done) => {
        const accent = (s: string) => th.fg("accent", s);
        const dim = (s: string) => th.fg("muted", s);
        const line = (s: string) => th.fg("border", s);
        const good = (s: string) => th.fg("success", s);
        const warn = (s: string) => th.fg("warning", s);
        const fit = (s: string, n: number) => truncateToWidth(s, Math.max(0, n), "…", true);
        const paired = (a: string, b: string, n: number) => fit(a, n - visibleWidth(b)) + b;
        function input(data: string) {
          const cancel = kb.matches(data, "tui.select.cancel");
          const enter = kb.matches(data, "tui.select.confirm");
          if (tooSmall) {
            if (cancel) done();
            return;
          }
          if (editing) {
            if (enter) { query = search.getValue().trim(); selections[1] = 0; }
            if (cancel || enter) editing = false;
            else search.handleInput(data);
            return;
          }
          if (cancel) {
            if (stack.length) stack.pop();
            else done();
            return;
          }
          notice = "";
          const top = stack.at(-1);
          if (top) {
            if (enter && top.action) {
              if (top.action === "review") {
                pending = false;
                notice = "已核对 · comp-17 确认失败 · 未重发";
              } else {
                selectedProfile = selections[3];
                notice = "已启用 · " + top.title + "（仅本次演示）";
              }
              stack.pop();
            } else if (enter && top.source) stack.push(top.source);
            return;
          }
          const rows = cards();
          const row = rows[selections[tab]];
          if (enter && row) stack.push(tab === 0 && row.source ? row.source : row);
          else if (matchesKey(data, "/")) { tab = 1; search.setValue(query); editing = true; }
          else if (matchesKey(data, "right") || matchesKey(data, "tab")) tab = (tab + 1) % tabs.length;
          else if (matchesKey(data, "left")) tab = (tab + tabs.length - 1) % tabs.length;
          else if (kb.matches(data, "tui.select.up")) selections[tab] = Math.max(0, selections[tab] - 1);
          else if (kb.matches(data, "tui.select.down")) selections[tab] = Math.max(0, Math.min(rows.length - 1, selections[tab] + 1));
          else if (/^[1-4]$/.test(data)) tab = Number(data) - 1;
        }
        const panel: Component & Focusable = {
          focused: false,
          invalidate() { search.invalidate(); },
          handleInput(data) { input(data); tui.requestRender(); },
          render(width) {
            const height = Math.min(21, tui.terminal.rows - 2);
            tooSmall = width < 48 || height < 14;
            if (tooSmall) return [fit("Esc 返回 · 请放大至 50×16", width)];
            const n = width - 6, slim = n < 74, short = height < 19;
            const row = (s: string) => line("│") + "  " + fit(s, n) + "  " + line("│");
            const border = (a: string, b: string) => line(a + "─".repeat(width - 2) + b);
            const rule = line("─".repeat(n));
            const top = stack.at(-1), rows = cards(), pick = selections[tab];
            const current = rows[pick];
            const body: string[] = [];
            const head = th.bold(accent("Dynamite")) + dim("  /  Pakka");
            body.push(paired(head, dim(slim ? "演示" : "pakka-dynamite  ·  当前路径  /  演示"), n));
            if (!short) body.push("");
            body.push(tabs.map((x,i) => i === tab ? th.style(` ${i+1} ${x} `, { bg: "selectedBg", fg: "accent", bold: true }) : dim(` ${i+1} ${x} `)).join(slim ? "" : "   "));
            body.push(rule);
            let keys = "";
            if (top) {
              const confirm = top.action === "review" ? "核对原回执" : "确认启用";
              body.push(accent(top.action ? confirm : top.label) + dim("  /  " + top.ref));
              body.push(th.bold(top.title));
              if (!short) body.push("");
              body.push(...wrapTextWithAnsi(top.text, n));
              if (!short) body.push("");
              body.push(...wrapTextWithAnsi(dim(top.note), n));
              keys = (top.source ? "Enter 查看原文    " : top.action ? `Enter ${confirm}    ` : "") + "Esc 返回";
            } else {
              if (notice) body.push(good(notice));
              else if (tab === 0) {
                const seg = Math.floor(n * 0.38);
                body.push(paired(th.bold("最近一次投影"), accent("≈76k / 200k  38%"), n));
                if (!short) {
                  body.push(accent("━".repeat(seg)) + line("─".repeat(n-seg)));
                  body.push(dim("原文 42k   摘要 12k   其他约 22k" + (slim ? "" : "     ·     普通水位 65%")));
                }
              } else if (tab === 1) {
                search.focused = this.focused && editing;
                body.push(editing ? search.render(n)[0] : paired(accent("搜索  ") + (query || "全部"), dim("当前路径"), n));
                if (!short) body.push(dim(`原文优先 · ${rows.length} 条结果 · 索引完整 · 已查完`));
              } else if (tab === 2) body.push(th.bold("项目接续") + dim("  /  约定、待办与史册"));
              else body.push(th.bold(selectedProfile < 0 ? "选择工作方式" : "当前 · " + profiles[selectedProfile].title) + dim("  /  Pakka"));
              if (!short) body.push("");
              if (!current) body.push(warn("没有匹配项。按 / 更换关键词。"));
              else {
                const left = slim ? n : Math.min(39, Math.floor(n * 0.43));
                const right = n - left - 5;
                const items = rows.map((item,i) => {
                  const tag = item.label === "待核对" ? warn(item.label) : dim(item.label);
                  const title = fit(tag, 8) + item.title;
                  return pick === i ? th.bg("selectedBg", fit(accent("› ") + th.bold(title), left)) : fit("  "+title,left);
                });
                if (slim) {
                  body.push(...items);
                  if (!short) body.push("");
                  body.push(accent(current.ref), ...wrapTextWithAnsi(current.text, n));
                } else {
                  const detail = [accent(current.ref), "", ...wrapTextWithAnsi(current.text,right), "", ...wrapTextWithAnsi(dim(current.note),right)];
                  for (let i=0; i<Math.max(items.length,detail.length); i++) body.push((items[i] ?? " ".repeat(left)) + line("  │  ") + (detail[i] ?? ""));
                }
              }
              const open = tab === 3 ? "预览" : current?.action === "review" ? "核对" : tab === 0 ? "原文" : "打开";
              keys = editing ? "Enter 搜索    Esc 取消" : `${slim ? "←→" : "←→ 切页    ↑↓ 选择"}   / 搜索   ${current ? `Enter ${open}   ` : ""}Esc 关闭`;
            }
            const space = height - 5;
            while (body.length < space) body.push("");
            return [border("╭","╮"), ...body.slice(0,space).map(row), row(rule), row(dim(keys)), row(""), border("╰","╯")];
          },
        };
        return panel;
      }, { overlay: true, overlayOptions: { width: 106, margin: 1 } });
      const status = pending ? "待核对 1" : selectedProfile === -1 ? "未配置" : "就绪";
      ctx.ui.setStatus("dy-preview", ctx.ui.theme.fg("muted", "D · " + status + "（演示）"));
    },
  });
}
