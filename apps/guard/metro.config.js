// Expo auto-detects the pnpm monorepo (watchFolders/nodeModulesPaths). NativeWind compiles global.css.
const { getDefaultConfig } = require("expo/metro-config");
const { withNativeWind } = require("nativewind/metro");

const config = getDefaultConfig(__dirname);

module.exports = withNativeWind(config, { input: "./global.css" });
