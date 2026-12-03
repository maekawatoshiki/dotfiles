// tmux kill-pane asks first: hand over to the shipped confirm dialog.

import { View, div } from "gpui-kit";
import { props, closeOverlay, openOverlay } from "herdr";

export default class TmuxKill extends View {
  init(_props, cx) {
    cx.timer.after(0, () => {
      closeOverlay(props().overlay);
      openOverlay({ mod: "confirm", kind: "dialog", width: 360, height: 150,
                    props: { title: "Close pane?", command: { name: "pane.close", args: {} } } });
    });
  }
  render() { return div(); }
}
