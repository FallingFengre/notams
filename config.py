import configparser
import os
import shutil
import sys

from service.paths import get_bundle_dir, get_config_path, is_frozen

# 实时查询默认使用纯 HTTP DAIP + 中国海事局 MSA；FAA FNS 历史查询由 /fetch_archive 单独按需调用
FETCH_DINS = False
FETCH_DAIP = True
FETCH_FNS = False
FETCH_MSA = True  # 中国海事局（纯 HTTP，零无头浏览器依赖）
FETCH_MSI = False  # U.S. Maritime Administration

# 本地航警数据过期时间，单位秒
FETCH_EXPIRE_TIME = 600
MSI_FETCH_EXPIRE_TIME = 600
# MSI爬取配置
# navArea: 4=NAVAREA IV, 12=NAVAREA VII, A=HYDROLANT, P=HYDROPAC, C=HYDROARC
MSI_NAV_AREAS = ['4', '12', 'A', 'P', 'C']
# dncRegion: 201-229 对应 DNC01-DNC29
MSI_DNC_REGIONS = []

EXCLUDE_RECTS = [
    # {'lat_min': 39.303183, 'lat_max': 40.856476, 'lon_min': 101.300003, 'lon_max': 105.242712},
    {'lat_min': 36.263957, 'lat_max': 45.841384, 'lon_min': 73.570446, 'lon_max': 90.944820},
    {'lat_min': 34.90, 'lat_max': 43.76, 'lon_min': 79.93, 'lon_max': 90.70},
    {'lat_min': 40.12, 'lat_max': 42.09, 'lon_min': 89.95, 'lon_max': 96.50},
    {'lat_min': 41.81, 'lat_max': 54.43, 'lon_min': 111.16, 'lon_max': 134.76},
    {'lat_min': 39.84, 'lat_max': 40.04, 'lon_min': 119.48, 'lon_max': 119.79},
    {'lat_min': 41.33, 'lat_max': 45.44, 'lon_min': 107.65, 'lon_max': 113.50}
]

ICAO_CODES_DEFAULT = (
    "AGGG AYPM DGAC EGGX FAJO FIMM KZAK LPPO MDCS MKJK MMFO MMFR MTEG "
    "MUFH NFFF NTTT NZZC NZZO RCAA RCSP RJJJ RKRR RPHI SCIZ SCTZ SMPM "
    "SOOO TNCF TTZP VCCF VECF VHHK VOMF VVGL VVHM VVHN VVTS VYYF WAAF "
    "WIIF WMFC WSJC YBBB YMMM ZBPE ZGZU ZHWH ZJSA ZLHW ZPKM ZSHA ZWUQ "
    "ZYSH"
)

# 旧版默认 32 代码集合：若用户本地存在自动生成的旧默认 config.ini，自动平滑升级至最新全球 FIR 集合；
# 若用户手工自定义过子集/扩展集，则严格保留用户自定义列表。
_LEGACY_ICAO_DEFAULT_SET = frozenset(
    "ZBPE ZGZU ZHWH ZJSA ZLHW ZPKM ZSHA ZWUQ ZYSH VVTS WSJC WIIF YMMM WMFC "
    "RPHI AYPM AGGG ANAU NFFF KZAK VYYF VCCF VOMF WAAF RJJJ RCAA YBBB VVGL "
    "VVHN VVHM RCSP WIIF".split()
)


def resolve_icao_codes(raw_codes: str | None) -> str:
    """Return effective FIR/ICAO code string with smooth upgrade for untouched legacy defaults."""
    if not raw_codes or not raw_codes.strip():
        return ICAO_CODES_DEFAULT
    tokens = raw_codes.upper().replace(",", " ").split()
    if not tokens:
        return ICAO_CODES_DEFAULT
    if frozenset(tokens) == _LEGACY_ICAO_DEFAULT_SET:
        return ICAO_CODES_DEFAULT
    return " ".join(tokens)


def _env_bool(name: str, default: bool) -> bool:
    val = os.environ.get(name)
    if val is None or not val.strip():
        return default
    return val.strip().lower() in ("1", "true", "yes", "on")


def load_config():
    config_file = get_config_path()
    cfg = configparser.ConfigParser()
    if not config_file.exists():
        bundled_cfg = get_bundle_dir() / 'config.ini'
        if bundled_cfg.exists() and bundled_cfg.resolve() != config_file.resolve():
            try:
                config_file.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(bundled_cfg, config_file)
            except OSError:
                pass

    if not config_file.exists():
        cfg['ICAO'] = {
            'codes': ICAO_CODES_DEFAULT
        }
        cfg['SERVER'] = {
            'host': '127.0.0.1',
            'port': '5000',
            'browser_mode': 'false'
        }
        cfg['WEBVIEW'] = {
            'host': '127.0.0.1',
            'port': '5000'
        }
        try:
            config_file.parent.mkdir(parents=True, exist_ok=True)
            with open(config_file, 'w', encoding='utf-8') as f:
                f.write('# FIR/ICAO配置，填写你需要获取的航警所在的飞行情报区（FIR）代码或机场ICAO代码\n')
                cfg.write(f)
        except OSError as exc:
            print(f"[配置] 写入默认配置失败 ({config_file}): {exc}")

    if config_file.exists():
        cfg.read(config_file, encoding='utf-8')

    if 'ICAO' not in cfg:
        cfg['ICAO'] = {'codes': ICAO_CODES_DEFAULT}
    else:
        cfg['ICAO']['codes'] = resolve_icao_codes(cfg.get('ICAO', 'codes', fallback=ICAO_CODES_DEFAULT))

    return cfg


config = load_config()
ICAO_CODES = resolve_icao_codes(config.get('ICAO', 'codes', fallback=ICAO_CODES_DEFAULT))

# Flask 服务器绑定配置（支持环境变量覆盖，便于 Docker / 自动化部署）
HOST = os.environ.get('NOTAMS_HOST') or config.get('SERVER', 'host', fallback='127.0.0.1')
PORT = int(os.environ.get('NOTAMS_PORT') or config.getint('SERVER', 'port', fallback=5000))

# 是否使用浏览器模式（macOS .app 冻结包默认走原生 pywebview 桌面窗口，除非显式指定 NOTAMS_BROWSER_MODE）
_is_macos_app_bundle = (
    is_frozen()
    and sys.platform == 'darwin'
    and '.app/contents/' in sys.executable.replace('\\', '/').lower()
)
_cfg_browser_mode = False if _is_macos_app_bundle else config.getboolean('SERVER', 'browser_mode', fallback=False)
BROWSER_MODE = _env_bool('NOTAMS_BROWSER_MODE', _cfg_browser_mode)

# pywebview 窗口连接配置（可以与服务器绑定地址不同）
_default_webview_host = '127.0.0.1' if HOST == '0.0.0.0' else HOST
WEBVIEW_HOST = os.environ.get('NOTAMS_WEBVIEW_HOST') or config.get('WEBVIEW', 'host', fallback=_default_webview_host)
WEBVIEW_PORT = int(os.environ.get('NOTAMS_PORT') or config.getint('WEBVIEW', 'port', fallback=PORT))

# Camoufox 无头浏览器会话配置（可选历史归档扩展使用）
PW_CHANNEL = config.get('PLAYWRIGHT', 'channel', fallback='auto')
PW_WINDOW_X = config.getint('PLAYWRIGHT', 'window_x', fallback=-32000)
PW_WINDOW_Y = config.getint('PLAYWRIGHT', 'window_y', fallback=-32000)
PW_PAGE_WAIT = config.getint('PLAYWRIGHT', 'page_wait_seconds', fallback=10)
PW_MAX_RETRIES = config.getint('PLAYWRIGHT', 'max_retries', fallback=3)
