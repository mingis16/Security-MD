/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./app/**/*.{ts,tsx}", "./src/**/*.{ts,tsx}"],
  darkMode: "media",
  presets: [require("nativewind/preset"), require("@guardops/ui-tokens/nativewind-preset")],
};
