import { defineConfig } from 'vite';
import { step2glb } from './server/step2glb';
import { workspace } from './server/workspace';

export default defineConfig({
  plugins: [step2glb(), workspace()],
});
