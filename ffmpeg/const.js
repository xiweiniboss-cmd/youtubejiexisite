export const CORE_VERSION = "0.12.10";
export const CORE_URL = `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/umd/ffmpeg-core.js`;
export var FFMessageType;
(function (FFMessageType) {
    FFMessageType["LOAD"] = "LOAD";
    FFMessageType["EXEC"] = "EXEC";
    FFMessageType["WRITE_FILE"] = "WRITE_FILE";
    FFMessageType["READ_FILE"] = "READ_FILE";
    FFMessageType["CREATE_DIR"] = "CREATE_DIR";
    FFMessageType["ERROR"] = "ERROR";
    FFMessageType["PROGRESS"] = "PROGRESS";
    FFMessageType["MOUNT"] = "MOUNT";
})(FFMessageType || (FFMessageType = {}));
