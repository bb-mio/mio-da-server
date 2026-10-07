"use strict";
// On/off flags the Ops bot sets and agents read at startup.
// success.disabled: the DA skips the Success Assistant app and poller.
const fs = require("fs");
const path = require("path");

const SUCCESS_DISABLED = path.join(__dirname, "..", "..", "data", "success.disabled");
const isSet = (file = SUCCESS_DISABLED) => fs.existsSync(file);
const set = (file, info = {}) => fs.writeFileSync(file, JSON.stringify(info));
const clear = (file) => { try { fs.unlinkSync(file); } catch {} };

module.exports = { SUCCESS_DISABLED, isSet, set, clear };
