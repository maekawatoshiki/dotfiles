// Cmd-M (tmux: bind m popup -E -d '#{pane_current_path}'): a shell in the current
// folder, peeked over the tab; --rm removes it when the shell exits.

import { View, div } from "gpui-kit";
import { run, props, closeOverlay, focused, terminals, hc, theme } from "herdr";

export default class TmuxPopup extends View {
  init(_props, cx) {
    const cwd = focused()?.cwd;
    cx.spawn(async (cx) => {
      const args = ["run", "--bg", "--json", "--no-parent", "--no-notify", "--rm"];
      if (cwd) args.push("--cwd", cwd);
      const r = await hc(args);
      let id = null;
      try { id = JSON.parse(r.stdout).address; } catch {}
      for (let i = 0; id && i < 30 && !terminals().some((t) => t.address === id); i++) await cx.sleep(100);
      closeOverlay(props().overlay);
      if (id) run("terminal.peek", { terminal: id });
    });
  }

  render() {
    const t = theme();
    return div().size_full().px(12).py(8).bg(t.popover).text_size(12).text_color(t.muted).child("opening shell…");
  }
}
