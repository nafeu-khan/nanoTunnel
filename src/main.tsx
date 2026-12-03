import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";
import { initPrefs } from "./settings";

initPrefs(); // theme + text size before first paint

// Wait (briefly) for the bundled Nerd Font: xterm measures its cell size once, at open.
const fonts = ["400", "700"].map((w) => document.fonts.load(`${w} 13px "nanoTunnel Mono"`));
const timeout = new Promise((r) => setTimeout(r, 1500));
Promise.race([Promise.all(fonts), timeout]).finally(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
