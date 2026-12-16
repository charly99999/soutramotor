/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        brand: {
          DEFAULT: '#FF6B00',
          dark: '#E05E00',
          light: '#FDF0E6',
        },
        peach: {
          DEFAULT: '#FDF0E6',
          border: '#F7DFCC',
        },
        ink: {
          DEFAULT: '#111113',
          soft: '#18181B',
        },
        canvas: '#F6F7F9',
      },
      fontFamily: {
        sans: ['"DM Sans"', '"Plus Jakarta Sans"', 'system-ui', 'sans-serif'],
        display: ['"Plus Jakarta Sans"', '"DM Sans"', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        card: '0 6px 24px rgba(17, 17, 19, 0.045)',
        dock: '0 16px 36px rgba(13, 13, 15, 0.28)',
      },
    },
  },
  plugins: [],
};
