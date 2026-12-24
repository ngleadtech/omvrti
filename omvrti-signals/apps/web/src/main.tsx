import { Capacitor, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// The top of every screen is dark, so the phone's status bar needs light text.
if (Capacitor.isNativePlatform()) void SystemBars.setStyle({ style: SystemBarsStyle.Dark }).catch(() => {});

createRoot(document.getElementById("root")!).render(
  <>
    <div className="status-strip" />
    <App />
  </>,
);
