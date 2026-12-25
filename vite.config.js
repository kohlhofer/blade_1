import { defineConfig } from 'vite';

// Relative base in builds so the bundle works from any path — GitHub Pages
// serves it under /blade_1/, not the root. Dev always serves from '/'.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? './' : '/',
}));