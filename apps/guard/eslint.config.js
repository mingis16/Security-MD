const { guardopsEslint } = require("@guardops/config/eslint");

module.exports = guardopsEslint({
  ignores: ["babel.config.js", "metro.config.js", "tailwind.config.js"],
});
