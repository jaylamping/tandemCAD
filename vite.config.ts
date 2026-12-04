import { defineConfig } from 'vite';
import { step2glb } from './server/step2glb.ts';
import { workspace } from './server/workspace.ts';
import { agentBridge } from './server/agent.ts';

export default defineConfig({
  base: './',
  server: {
    allowedHosts: ['.ts.net'],
  },
  preview: {
    allowedHosts: ['.ts.net'],
  },
  plugins: [step2glb(), workspace(), agentBridge()],
});
