const mac = process.platform === 'darwin';
export const newTaskLabel = mac ? 'New task ⌘ N' : 'New task Ctrl N';
export const followUpHint = mac ? 'Queue a follow-up · ⌘↩ steers now' : 'Queue a follow-up · Ctrl+Enter steers now';
export const steerDescription = mac ? /Command Enter to steer the running turn/ : /Control Enter to steer the running turn/;
