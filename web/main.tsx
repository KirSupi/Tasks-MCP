import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.js";
import { t } from "./i18n.js";
import "@fontsource-variable/inter";
import "@fontsource-variable/geist-mono";
import "./global.css";
import "./themes.css";

const root = document.getElementById("root");
if (!root) throw new Error(t("Application root is missing.", "Не найден корневой элемент приложения."));
createRoot(root).render(<StrictMode><App /></StrictMode>);
