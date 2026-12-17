import { defineConfig } from "wxt";

export default defineConfig({
  manifest: {
    name: "Personal Browser Agent",
    description: "Connects your Chrome browser to your Personal Browser Agent server.",
    permissions: ["storage", "tabs", "tabGroups", "alarms", "activeTab", "scripting"],
    host_permissions: ["<all_urls>"],
  },
  vite: () => ({
    envDir: "../..",
  }),
});
