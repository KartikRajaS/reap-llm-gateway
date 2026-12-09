/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // Semantic design tokens (Phase 4). New UI uses these; legacy slate-* maps to the same values.
        surface: { 0: '#020617', 1: '#0f172a', 2: '#111c33' },
        ink: { 1: '#f1f5f9', 2: '#94a3b8' },
        line: '#1e293b',
        ok: '#34d399',
        warn: '#fbbf24',
        bad: '#f87171',
        info: '#38bdf8',
      },
      fontSize: {
        // Type scale: 12 floor · 13 · 14 · 16 · 20 · 28
        xs: ['0.75rem', { lineHeight: '1.1rem' }],
        'table': ['0.8125rem', { lineHeight: '1.25rem' }],
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
    },
  },
  plugins: [],
};
