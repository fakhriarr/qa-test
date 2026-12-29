"use client";

import { useEffect, useState } from "react";
import { Select } from "@/components/affect/select";
import { IconMonitor, IconMoon, IconSun } from "@/components/icons";

const themes = [
  { value: "system", label: "Sistem", icon: <IconMonitor size={16} /> },
  { value: "light", label: "Terang", icon: <IconSun size={16} /> },
  { value: "dark", label: "Gelap", icon: <IconMoon size={16} /> },
];

function applyTheme(choice: string) {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = choice === "system" ? (prefersDark ? "dark" : "light") : choice;
}

export function ThemeSelect() {
  const [preference, setPreference] = useState("system");

  useEffect(() => {
    const choice = document.documentElement.dataset.preference ?? "system";
    setPreference(choice);
    applyTheme(choice);
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    function syncSystem() {
      if (document.documentElement.dataset.preference === "system") applyTheme("system");
    }
    system.addEventListener("change", syncSystem);
    return () => system.removeEventListener("change", syncSystem);
  }, []);

  function changeTheme(choice: string) {
    document.documentElement.dataset.preference = choice;
    applyTheme(choice);
    setPreference(choice);
    try {
      localStorage.setItem("qa-theme", choice);
    } catch {
      // The choice still applies when the browser blocks storage.
    }
  }

  return (
    <Select
      aria-label="Tema tampilan"
      className="theme-select"
      size="sm"
      options={themes}
      value={preference}
      onChange={changeTheme}
    />
  );
}
