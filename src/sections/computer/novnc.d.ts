// @novnc/novnc ships no type declarations. We only use it via a dynamic
// `import("@novnc/novnc")` cast to `any` in VncViewer.tsx, so an ambient `any`
// module declaration is sufficient (mirrors oc-workspace's usage).
declare module "@novnc/novnc";
