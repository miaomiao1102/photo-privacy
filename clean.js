/*
 * 照片隐私清理 — 本地元数据解析与清理逻辑
 *
 * 纯函数实现：浏览器里挂到 window.PhotoPrivacy，Node 里 module.exports。
 * 不做任何网络请求，不重新编码像素，只在文件容器层剥离元数据：
 *  - JPEG：保留无缩略图的 JFIF APP0 / Adobe APP14 与全部图像数据段，
 *          删除 EXIF/XMP APP1、Photoshop APP13、注释 COM、MPF 等，
 *          截断 EOI 之后附带的动态照片视频等尾部数据。
 *          若原图 Orientation != 1，插入只含 Orientation 一个标签的
 *          最小 EXIF，避免竖拍照片被转 sideways，同时不带任何隐私字段。
 *  - PNG ：只保留渲染必需 chunk，删除 eXIf/tEXt/iTXt/zTXt/tIME/caBX 等。
 *  - WebP：删除 EXIF/XMP chunk，修正 RIFF 长度与 VP8X 功能标志；
 *          Orientation != 1 且有 VP8X 时插入只含 Orientation 的最小 EXIF。
 */
(function (global) {
  'use strict';

  /* ---------------- 基础工具 ---------------- */

  function toU8(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new Error('输入不是字节数据');
  }

  function ascii(bytes, start, len) {
    var s = '';
    var end = Math.min(bytes.length, start + len);
    for (var i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function startsWithAscii(bytes, start, str) {
    if (start + str.length > bytes.length) return false;
    for (var i = 0; i < str.length; i++) {
      if (bytes[start + i] !== str.charCodeAt(i)) return false;
    }
    return true;
  }

  function containsAscii(bytes, start, end, str) {
    var limit = Math.min(end, bytes.length) - str.length;
    for (var i = start; i <= limit; i++) {
      if (startsWithAscii(bytes, i, str)) return true;
    }
    return false;
  }

  function concatBytes(parts) {
    var total = 0;
    parts.forEach(function (p) { total += p.length; });
    var out = new Uint8Array(total);
    var pos = 0;
    parts.forEach(function (p) { out.set(p, pos); pos += p.length; });
    return out;
  }

  function decodeText(bytes, start, len) {
    // 优先 UTF-8，失败时逐字节 latin1，避免抛错中断整批处理
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(start, start + len));
    } catch (e) {
      return ascii(bytes, start, len);
    }
  }

  function cleanString(s) {
    if (typeof s !== 'string') return null;
    s = s.replace(/\0+$/g, '').trim();
    return s.length ? s : null;
  }

  /* ---------------- 文件名日期检测 ---------------- */

  function filenameHasDateTime(name) {
    if (!name) return false;
    var base = String(name).split(/[\\/]/).pop();
    // 20261226 / 2026-12-26 / 2026_12_26_023015 / IMG_20261226_023015 等
    if (/(?:19|20)\d{2}[-_.]?(?:0[1-9]|1[0-2])[-_.]?(?:0[1-9]|[12]\d|3[01])/.test(base)) return true;
    // 13 位毫秒时间戳 / 10 位秒时间戳（2010 年之后的大致范围）
    if (/(?:^|\D)1[3-9]\d{11}(?:\D|$)/.test(base)) return true;
    if (/(?:^|\D)1[3-9]\d{8}(?:\D|$)/.test(base)) return true;
    return false;
  }

  /* ---------------- TIFF / EXIF 解析 ---------------- */

  var TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

  var IDENTIFIER_TAGS = {
    0x013B: '作者',
    0x8298: '版权信息',
    0x010E: '图片描述',
    0x013C: '主机/电脑名',
    0xA434: '镜头型号',
    0xA435: '镜头序列号',
    0xA431: '机身序列号',
    0xA430: '相机主人姓名',
    0x9C9B: '标题（XP）',
    0x9C9C: '备注（XP）',
    0x9C9D: '作者（XP）',
    0x9C9E: '关键词（XP）',
    0x9C9F: '主题（XP）'
  };

  function emptyTiffInfo() {
    return {
      orientation: null,
      make: null,
      model: null,
      software: null,
      datetime: null,
      datetimeOriginal: null,
      identifiers: [],        // [{label}] 只记类型，不回传具体值给 UI 展示
      hasGPS: false,
      hasThumbnail: false,
      hasIccProfile: false,
      nonOrientationTagCount: 0
    };
  }

  function parseTiff(bytes, tiffStart, tiffEnd) {
    var info = emptyTiffInfo();
    tiffEnd = Math.min(tiffEnd == null ? bytes.length : tiffEnd, bytes.length);
    if (tiffStart < 0 || tiffStart + 8 > tiffEnd) return info;

    var little;
    if (bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49) little = true;       // II
    else if (bytes[tiffStart] === 0x4D && bytes[tiffStart + 1] === 0x4D) little = false; // MM
    else return info;

    function u16(off) {
      if (off < 0 || off + 2 > tiffEnd) return null;
      return little ? (bytes[off] | (bytes[off + 1] << 8))
                    : ((bytes[off] << 8) | bytes[off + 1]);
    }
    function u32(off) {
      if (off < 0 || off + 4 > tiffEnd) return null;
      return little
        ? (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0
        : (((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0);
    }

    if (u16(tiffStart + 2) !== 42) return info;
    var firstIfd = u32(tiffStart + 4);
    if (firstIfd == null) return info;

    var visited = {};

    function readValue(entryOff, type, count) {
      var size = (TYPE_SIZES[type] || 1) * count;
      if (size < 0 || size > tiffEnd - tiffStart) return null;
      var valueOff;
      if (size <= 4) {
        valueOff = entryOff + 8;
      } else {
        var rel = u32(entryOff + 8);
        if (rel == null) return null;
        valueOff = tiffStart + rel;
      }
      if (valueOff < tiffStart || valueOff + size > tiffEnd) return null;
      if (type === 2) { // ASCII
        return cleanString(decodeText(bytes, valueOff, size));
      }
      if (type === 3 || type === 8) { // SHORT / SSHORT
        return count >= 1 ? u16(valueOff) : null;
      }
      if (type === 4 || type === 9 || type === 13) { // LONG / SLONG / IFD
        return count >= 1 ? u32(valueOff) : null;
      }
      if (type === 1 || type === 6 || type === 7) { // BYTE / SBYTE / UNDEFINED
        return size ? bytes[valueOff] : null;
      }
      // RATIONAL 等：只关心“存在”，不回传数值（尤其是 GPS 坐标）
      return true;
    }

    function readIfd(relOff, kind, depth) {
      if (relOff == null || depth > 4) return;
      var off = tiffStart + relOff;
      if (off < tiffStart || off + 2 > tiffEnd) return;
      if (visited[off]) return;
      visited[off] = true;
      var count = u16(off);
      if (count == null || count > 512) return;
      var entriesStart = off + 2;
      if (entriesStart + count * 12 + 4 > tiffEnd) return;

      for (var i = 0; i < count; i++) {
        var e = entriesStart + i * 12;
        var tag = u16(e);
        var type = u16(e + 2);
        var cnt = u32(e + 4);
        if (tag == null || type == null || cnt == null) continue;
        if (!TYPE_SIZES[type] || cnt > 1000000) continue;
        var value = readValue(e, type, cnt);

        if (kind === 'gps') {
          // GPS IFD 里只要有经纬度相关标签就判定含定位，绝不读出坐标展示
          if (tag >= 0x0000 && tag <= 0x001F) info.hasGPS = true;
          info.nonOrientationTagCount++;
          continue;
        }
        if (kind === 'ifd1') {
          if (tag === 0x0201 || tag === 0x0202) info.hasThumbnail = true;
          info.nonOrientationTagCount++;
          continue;
        }

        switch (tag) {
          case 0x0112: // Orientation
            if (typeof value === 'number' && value >= 1 && value <= 8) info.orientation = value;
            break; // Orientation 本身不算隐私标签
          case 0x010F: info.make = cleanString(value) || info.make; info.nonOrientationTagCount++; break;
          case 0x0110: info.model = cleanString(value) || info.model; info.nonOrientationTagCount++; break;
          case 0x0131: info.software = cleanString(value) || info.software; info.nonOrientationTagCount++; break;
          case 0x0132: info.datetime = cleanString(value) || info.datetime; info.nonOrientationTagCount++; break;
          case 0x9003: info.datetimeOriginal = cleanString(value) || info.datetimeOriginal; info.nonOrientationTagCount++; break;
          case 0x9004: info.datetimeOriginal = info.datetimeOriginal || cleanString(value); info.nonOrientationTagCount++; break;
          case 0x8769: // Exif IFD 指针
            info.nonOrientationTagCount++;
            if (typeof value === 'number') readIfd(value, 'exif', depth + 1);
            break;
          case 0x8825: // GPS IFD 指针
            info.nonOrientationTagCount++;
            if (typeof value === 'number') readIfd(value, 'gps', depth + 1);
            break;
          case 0xA005: // Interop IFD
            info.nonOrientationTagCount++;
            break;
          default:
            info.nonOrientationTagCount++;
            if (IDENTIFIER_TAGS[tag] && value !== null && value !== '') {
              var label = IDENTIFIER_TAGS[tag];
              var exists = info.identifiers.some(function (x) { return x.label === label; });
              if (!exists) info.identifiers.push({ label: label });
            }
            break;
        }
      }

      var next = u32(entriesStart + count * 12);
      if (kind === 'ifd0' && next) readIfd(next, 'ifd1', depth + 1);
    }

    readIfd(firstIfd, 'ifd0', 0);
    return info;
  }

  function mergeTiffInfo(report, info) {
    if (!info) return;
    if (info.orientation != null && report.orientation == null) report.orientation = info.orientation;
    report.make = report.make || info.make;
    report.model = report.model || info.model;
    report.software = report.software || info.software;
    report.datetime = report.datetime || info.datetime;
    report.datetimeOriginal = report.datetimeOriginal || info.datetimeOriginal;
    if (info.hasGPS) report.hasGPS = true;
    if (info.hasThumbnail) report.hasThumbnail = true;
    if (info.nonOrientationTagCount > 0) report.hasExifMetadata = true;
    (info.identifiers || []).forEach(function (id) {
      if (!report.identifiers.some(function (x) { return x.label === id.label; })) {
        report.identifiers.push(id);
      }
    });
  }

  /* 只含 Orientation 一个标签的最小 TIFF（小端），无任何隐私字段 */
  function buildOrientationOnlyTiff(orientation) {
    var b = new Uint8Array(26);
    b[0] = 0x49; b[1] = 0x49;          // II
    b[2] = 42; b[3] = 0;               // 42
    b[4] = 8;                          // IFD0 offset = 8
    b[8] = 1; b[9] = 0;                // 1 个标签
    b[10] = 0x12; b[11] = 0x01;        // tag 0x0112 Orientation
    b[12] = 3; b[13] = 0;              // type SHORT
    b[14] = 1;                         // count 1
    b[18] = orientation & 0xFF; b[19] = 0; // value + padding
    // next IFD offset = 0（b[22..25] 已为 0）
    return b;
  }

  /* ---------------- 通用报告 ---------------- */

  function baseReport(format, filename) {
    return {
      format: format,
      width: null,
      height: null,
      orientation: null,
      hasGPS: false,
      hasExifMetadata: false,
      hasXmp: false,
      hasThumbnail: false,
      make: null,
      model: null,
      software: null,
      datetime: null,
      datetimeOriginal: null,
      identifiers: [],
      textChunks: [],
      hasComment: false,
      hasCredentials: false,
      hasMotionPhoto: false,
      trailingBytes: 0,
      filenameHasDateTime: filenameHasDateTime(filename),
      warnings: []
    };
  }

  function detectFormat(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'jpeg';
    if (bytes.length >= 8 &&
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47 &&
        bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) return 'png';
    if (bytes.length >= 12 && startsWithAscii(bytes, 0, 'RIFF') && startsWithAscii(bytes, 8, 'WEBP')) return 'webp';
    return 'unsupported';
  }

  function unsupportedReason(bytes, filename) {
    var name = String(filename || '').toLowerCase();
    if (bytes.length >= 12 && startsWithAscii(bytes, 4, 'ftyp')) {
      var brand = ascii(bytes, 8, 4).toLowerCase();
      if (['heic', 'heix', 'hevc', 'mif1', 'mif2', 'heim', 'heis'].indexOf(brand) >= 0 || /\.hei[cf]$/.test(name)) {
        return '这是 HEIC/HEIF 照片，这个工具暂时处理不了。请先在相册里把它转成 JPG（或截图保存），再选进来清理。';
      }
      if (brand === 'avif' || /\.avif$/.test(name)) {
        return '这是 AVIF 图片，这个工具暂时处理不了。请先转成 JPG/PNG 再选进来清理。';
      }
    }
    if (/\.hei[cf]$/.test(name)) {
      return '这是 HEIC/HEIF 照片，这个工具暂时处理不了。请先在相册里把它转成 JPG（或截图保存），再选进来清理。';
    }
    if (startsWithAscii(bytes, 0, 'GIF8')) return '这是 GIF 动图，这个工具只清理 JPG/PNG/WebP 照片。';
    if (startsWithAscii(bytes, 0, 'BM')) return '这是 BMP 图片，这个工具只清理 JPG/PNG/WebP 照片，请先转成 JPG/PNG。';
    if ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 42) ||
        (bytes[0] === 0x4D && bytes[1] === 0x4D && bytes[2] === 0 && bytes[3] === 42)) {
      return '这是 TIFF 图片，这个工具只清理 JPG/PNG/WebP 照片，请先转成 JPG/PNG。';
    }
    return '认不出这个文件格式，这个工具只清理 JPG/PNG/WebP 照片。';
  }

  /* ---------------- JPEG ---------------- */

  function scanJpeg(bytes, filename, wantClean) {
    var report = baseReport('jpeg', filename);
    if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
      throw new Error('JPEG 文件头损坏，无法处理。');
    }
    var kept = [bytes.subarray(0, 2)]; // SOI
    var firstKeptIsApp0 = false;
    var pos = 2;
    var sawEoi = false;
    var sawSos = false;

    while (pos < bytes.length) {
      if (bytes[pos] !== 0xFF) {
        throw new Error('JPEG 结构损坏（标记位置不对），为安全起见不处理这张。');
      }
      // 跳过填充的 0xFF
      var markerPos = pos;
      while (markerPos < bytes.length && bytes[markerPos] === 0xFF) markerPos++;
      if (markerPos >= bytes.length) break;
      var marker = bytes[markerPos];
      var segStart = markerPos - 1; // 最后一个 FF 是标记前缀

      if (marker === 0xD9) { // EOI
        kept.push(bytes.subarray(segStart, markerPos + 1));
        pos = markerPos + 1;
        sawEoi = true;
        break;
      }
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { // 独立标记，无长度
        kept.push(bytes.subarray(segStart, markerPos + 1));
        pos = markerPos + 1;
        continue;
      }
      if (marker === 0x00 || marker === 0xD8) {
        throw new Error('JPEG 结构损坏，为安全起见不处理这张。');
      }
      if (markerPos + 3 > bytes.length) throw new Error('JPEG 文件被截断，无法处理。');
      var segLen = (bytes[markerPos + 1] << 8) | bytes[markerPos + 2]; // 含长度字段本身
      if (segLen < 2) throw new Error('JPEG 段长度损坏，无法处理。');
      var segTotal = 2 + segLen;
      var segEnd = segStart + segTotal;
      if (segEnd > bytes.length) throw new Error('JPEG 文件被截断，无法处理。');
      var dataStart = segStart + 4;
      var dataLen = segLen - 2;
      var segment = bytes.subarray(segStart, segEnd);

      var keep = true;
      var segmentOverride = null;
      if (marker >= 0xE0 && marker <= 0xEF) { // APPn
        if (marker === 0xE0 && startsWithAscii(bytes, dataStart, 'JFIF\0')) {
          keep = true;
          if (kept.length === 1) firstKeptIsApp0 = true;
          // JFIF 头里可能内嵌缩略图（裁剪前的样子）：只保留 16 字节标准头
          if (segTotal > 18) {
            report.hasThumbnail = true;
            segmentOverride = new Uint8Array(bytes.subarray(segStart, segStart + 18));
            segmentOverride[2] = 0; segmentOverride[3] = 16; // 段长度
            segmentOverride[16] = 0; segmentOverride[17] = 0; // 缩略图宽高清零
          }
        } else if (marker === 0xE1 && startsWithAscii(bytes, dataStart, 'Exif\0\0')) {
          keep = false;
          mergeTiffInfo(report, parseTiff(bytes, dataStart + 6, segEnd));
        } else if (marker === 0xE1 &&
                   (startsWithAscii(bytes, dataStart, 'http://ns.adobe.com/xap/1.0/\0') ||
                    startsWithAscii(bytes, dataStart, 'http://ns.adobe.com/xmp/extension/\0'))) {
          keep = false;
          report.hasXmp = true;
          if (containsAscii(bytes, dataStart, segEnd, 'MotionPhoto') ||
              containsAscii(bytes, dataStart, segEnd, 'MicroVideo') ||
              containsAscii(bytes, dataStart, segEnd, 'GCamera')) {
            report.hasMotionPhoto = true;
          }
          if (containsAscii(bytes, dataStart, segEnd, 'GPSLatitude') ||
              containsAscii(bytes, dataStart, segEnd, 'GPSLongitude')) {
            report.hasGPS = true;
          }
        } else if (marker === 0xE2 && startsWithAscii(bytes, dataStart, 'ICC_PROFILE\0')) {
          keep = false; // 色彩配置文件可能带厂商/版权文字，隐私优先一律删除
          report.hasIccProfile = true;
        } else if (marker === 0xE2 && startsWithAscii(bytes, dataStart, 'MP Extension')) {
          keep = false;
          report.hasMotionPhoto = true; // MPF 多图/动态照片结构
        } else if (marker === 0xEE && startsWithAscii(bytes, dataStart, 'Adobe')) {
          keep = true; // Adobe 色彩变换标记，渲染需要
        } else {
          keep = false; // APP13 Photoshop、JFXX 缩略图、其它 APPn 一律删除
          if (marker === 0xED) report.hasComment = true;
        }
      } else if (marker === 0xFE) { // COM 注释
        keep = false;
        report.hasComment = true;
      } else if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        // SOF：尺寸
        if (dataLen >= 5) {
          report.height = (bytes[dataStart + 1] << 8) | bytes[dataStart + 2];
          report.width = (bytes[dataStart + 3] << 8) | bytes[dataStart + 4];
        }
        keep = true;
      } else {
        keep = true; // DQT/DHT/DRI/SOS 头/DNL 等图像数据相关段
      }

      if (keep) kept.push(segmentOverride || segment);
      pos = segEnd;

      if (marker === 0xDA) { // SOS：后面是熵编码扫描数据，原样保留到下一个真标记
        sawSos = true;
        var i = pos;
        var scanEnd = bytes.length;
        while (i < bytes.length) {
          if (bytes[i] === 0xFF) {
            var next = i + 1 < bytes.length ? bytes[i + 1] : 0;
            if (next === 0x00 || (next >= 0xD0 && next <= 0xD7)) { i += 2; continue; }
            if (next === 0xFF) { i += 1; continue; } // 填充
            scanEnd = i;
            break;
          }
          i++;
        }
        if (scanEnd > pos) kept.push(bytes.subarray(pos, scanEnd));
        pos = scanEnd;
      }
    }

    if (!sawEoi) throw new Error('JPEG 没有正常结尾（可能已损坏或被截断），为安全起见不处理这张。');
    if (!sawSos) throw new Error('JPEG 里没有图像数据，无法处理。');

    if (pos < bytes.length) {
      var trailing = bytes.subarray(pos);
      var allZero = trailing.every(function (b) { return b === 0; });
      if (!allZero) {
        report.trailingBytes = trailing.length;
        if (containsAscii(bytes, pos, bytes.length, 'ftyp') || trailing.length > 1024) {
          report.hasMotionPhoto = true;
        }
      }
    }

    var cleaned = null;
    if (wantClean) {
      if (report.orientation != null && report.orientation !== 1) {
        var tiff = buildOrientationOnlyTiff(report.orientation);
        var app1Len = 2 + 6 + tiff.length;
        var app1 = new Uint8Array(2 + app1Len);
        app1[0] = 0xFF; app1[1] = 0xE1;
        app1[2] = (app1Len >> 8) & 0xFF; app1[3] = app1Len & 0xFF;
        app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // Exif\0\0
        app1.set(tiff, 10);
        kept.splice(firstKeptIsApp0 ? 2 : 1, 0, app1);
      }
      cleaned = concatBytes(kept);
    }
    return { report: report, cleaned: cleaned };
  }

  /* ---------------- PNG ---------------- */

  var PNG_KEEP = {
    IHDR: true, PLTE: true, tRNS: true, gAMA: true, cHRM: true,
    sRGB: true, acTL: true, fcTL: true, fdAT: true, IDAT: true, IEND: true
  };

  function scanPng(bytes, filename, wantClean) {
    var report = baseReport('png', filename);
    var kept = [bytes.subarray(0, 8)];
    var pos = 8;
    var sawIend = false;
    var sawIdat = false;

    while (pos + 8 <= bytes.length) {
      var len = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
      var type = ascii(bytes, pos + 4, 4);
      var chunkTotal = 12 + len;
      if (len > bytes.length || pos + chunkTotal > bytes.length) {
        throw new Error('PNG 结构损坏或被截断，为安全起见不处理这张。');
      }
      var dataStart = pos + 8;
      var dataEnd = dataStart + len;

      if (type === 'IHDR' && len >= 8) {
        report.width = ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) |
                        (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
        report.height = ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) |
                         (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
      } else if (type === 'eXIf') {
        mergeTiffInfo(report, parseTiff(bytes, dataStart, dataEnd));
      } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
        var kwEnd = dataStart;
        while (kwEnd < dataEnd && bytes[kwEnd] !== 0) kwEnd++;
        var keyword = cleanString(decodeText(bytes, dataStart, kwEnd - dataStart)) || '文本';
        if (report.textChunks.indexOf(keyword) < 0) report.textChunks.push(keyword);
        var kwLower = keyword.toLowerCase();
        if (kwLower.indexOf('gps') >= 0 || kwLower.indexOf('location') >= 0 ||
            kwLower.indexOf('latitude') >= 0 || kwLower.indexOf('longitude') >= 0) {
          report.hasGPS = true;
        }
        if (type === 'tEXt' && kwEnd + 1 < dataEnd) {
          var textVal = cleanString(decodeText(bytes, kwEnd + 1, dataEnd - kwEnd - 1));
          if (kwLower === 'creation time' || kwLower === 'date' || kwLower === 'datetime') {
            report.datetime = report.datetime || textVal;
          } else if (kwLower === 'software') {
            report.software = report.software || textVal;
          } else if (kwLower === 'author' || kwLower === 'copyright' || kwLower === 'description' || kwLower === 'comment') {
            var label = { author: '作者', copyright: '版权信息', description: '图片描述', comment: '备注' }[kwLower];
            if (label && !report.identifiers.some(function (x) { return x.label === label; })) {
              report.identifiers.push({ label: label });
            }
          }
        }
      } else if (type === 'tIME') {
        report.datetime = report.datetime || '（文件里记录了修改时间）';
      } else if (type === 'iCCP') {
        report.hasIccProfile = true;
      } else if (type === 'caBX' || type === 'JUMBF' || type === 'c2pa') {
        report.hasCredentials = true;
      } else if (type === 'IDAT') {
        sawIdat = true;
      }

      if (PNG_KEEP[type]) kept.push(bytes.subarray(pos, pos + chunkTotal));
      pos += chunkTotal;
      if (type === 'IEND') { sawIend = true; break; }
    }

    if (!sawIend || !sawIdat) throw new Error('PNG 不完整（缺图像数据或结尾），为安全起见不处理这张。');
    if (pos < bytes.length) {
      var trailing = bytes.subarray(pos);
      if (!trailing.every(function (b) { return b === 0; })) report.trailingBytes = trailing.length;
    }
    return { report: report, cleaned: wantClean ? concatBytes(kept) : null };
  }

  /* ---------------- WebP ---------------- */

  var WEBP_KEEP = { 'VP8X': true, 'ANIM': true, 'ANMF': true, 'ALPH': true, 'VP8 ': true, 'VP8L': true };

  function webpChunk(fourcc, payload) {
    var out = new Uint8Array(8 + payload.length + (payload.length % 2));
    for (var i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i);
    out[4] = payload.length & 0xFF;
    out[5] = (payload.length >> 8) & 0xFF;
    out[6] = (payload.length >> 16) & 0xFF;
    out[7] = (payload.length >> 24) & 0xFF;
    out.set(payload, 8);
    return out;
  }

  function scanWebp(bytes, filename, wantClean) {
    var report = baseReport('webp', filename);
    var riffSize = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
    var riffEnd = Math.min(bytes.length, 8 + riffSize);
    if (riffEnd < 12) throw new Error('WebP 文件损坏，无法处理。');
    if (bytes.length > 8 + riffSize) {
      var trailing = bytes.subarray(8 + riffSize);
      if (!trailing.every(function (b) { return b === 0; })) report.trailingBytes = trailing.length;
    }

    var kept = [];
    var vp8xIndex = -1;
    var pos = 12;
    var sawImage = false;

    while (pos + 8 <= riffEnd) {
      var fourcc = ascii(bytes, pos, 4);
      var size = (bytes[pos + 4] | (bytes[pos + 5] << 8) | (bytes[pos + 6] << 16) | (bytes[pos + 7] << 24)) >>> 0;
      var dataStart = pos + 8;
      var dataEnd = dataStart + size;
      if (dataEnd > riffEnd) throw new Error('WebP 结构损坏或被截断，为安全起见不处理这张。');
      var chunkTotal = 8 + size + (size % 2);

      if (fourcc === 'VP8X' && size >= 10) {
        report.width = 1 + (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16));
        report.height = 1 + (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16));
        var payload = new Uint8Array(bytes.subarray(dataStart, dataEnd));
        payload[0] = payload[0] & ~0x20 & ~0x08 & ~0x04; // 清掉 ICC / EXIF / XMP 标志
        vp8xIndex = kept.length;
        kept.push({ fourcc: fourcc, payload: payload });
      } else if (fourcc === 'EXIF') {
        var tiffOff = startsWithAscii(bytes, dataStart, 'Exif\0\0') ? dataStart + 6 : dataStart;
        mergeTiffInfo(report, parseTiff(bytes, tiffOff, dataEnd));
      } else if (fourcc === 'ICCP') {
        report.hasIccProfile = true;
      } else if (fourcc === 'XMP ') {
        report.hasXmp = true;
        if (containsAscii(bytes, dataStart, dataEnd, 'GPSLatitude') ||
            containsAscii(bytes, dataStart, dataEnd, 'GPSLongitude')) report.hasGPS = true;
      } else if (WEBP_KEEP[fourcc]) {
        if (fourcc === 'VP8 ' || fourcc === 'VP8L' || fourcc === 'ANMF') sawImage = true;
        if (fourcc === 'VP8L' && size >= 5 && bytes[dataStart] === 0x2F && report.width == null) {
          var bits = bytes[dataStart + 1] | (bytes[dataStart + 2] << 8) |
                     (bytes[dataStart + 3] << 16) | (bytes[dataStart + 4] << 24);
          report.width = (bits & 0x3FFF) + 1;
          report.height = ((bits >> 14) & 0x3FFF) + 1;
        }
        if (fourcc === 'VP8 ' && size >= 10 && report.width == null &&
            bytes[dataStart + 3] === 0x9D && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2A) {
          report.width = (bytes[dataStart + 6] | (bytes[dataStart + 7] << 8)) & 0x3FFF;
          report.height = (bytes[dataStart + 8] | (bytes[dataStart + 9] << 8)) & 0x3FFF;
        }
        kept.push({ fourcc: fourcc, payload: bytes.subarray(dataStart, dataEnd) });
      }
      // 其它未知 chunk 一律删除（隐私优先）
      pos += chunkTotal;
    }

    if (!sawImage) throw new Error('WebP 里没有图像数据，无法处理。');

    var cleaned = null;
    if (wantClean) {
      if (report.orientation != null && report.orientation !== 1) {
        if (vp8xIndex >= 0) {
          kept[vp8xIndex].payload[0] |= 0x08; // 重新点亮 EXIF 标志（只含方向）
          kept.push({ fourcc: 'EXIF', payload: buildOrientationOnlyTiff(report.orientation) });
        } else {
          report.warnings.push('这张 WebP 的方向信息无法在不重编码的情况下保留，清理后方向可能不对，请先转成 JPG 再清理。');
        }
      }
      var parts = kept.map(function (c) { return webpChunk(c.fourcc, c.payload); });
      var body = concatBytes(parts);
      var header = new Uint8Array(12);
      header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
      var totalSize = 4 + body.length;
      header[4] = totalSize & 0xFF;
      header[5] = (totalSize >> 8) & 0xFF;
      header[6] = (totalSize >> 16) & 0xFF;
      header[7] = (totalSize >> 24) & 0xFF;
      header.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
      cleaned = concatBytes([header, body]);
    }
    return { report: report, cleaned: cleaned };
  }

  /* ---------------- 对外 API ---------------- */

  function scan(bytes, filename, wantClean) {
    var format = detectFormat(bytes);
    if (format === 'jpeg') return scanJpeg(bytes, filename, wantClean);
    if (format === 'png') return scanPng(bytes, filename, wantClean);
    if (format === 'webp') return scanWebp(bytes, filename, wantClean);
    var report = baseReport('unsupported', filename);
    report.unsupportedReason = unsupportedReason(bytes, filename);
    return { report: report, cleaned: null };
  }

  function parseImage(input, filename) {
    var bytes = toU8(input);
    return scan(bytes, filename, false).report;
  }

  function verifyReport(report) {
    var issues = [];
    if (report.hasGPS) issues.push('仍含 GPS 定位');
    if (report.datetime || report.datetimeOriginal) issues.push('仍含拍摄时间');
    if (report.make || report.model) issues.push('仍含手机/相机型号');
    if (report.software) issues.push('仍含软件信息');
    if (report.identifiers && report.identifiers.length) issues.push('仍含标识信息');
    if (report.hasXmp) issues.push('仍含 XMP 信息');
    if (report.textChunks && report.textChunks.length) issues.push('仍含文本信息');
    if (report.hasComment) issues.push('仍含注释');
    if (report.hasCredentials) issues.push('仍含来源凭证');
    if (report.hasMotionPhoto) issues.push('仍含动态照片附带数据');
    if (report.trailingBytes > 0) issues.push('文件尾仍有附带数据');
    if (report.hasExifMetadata) issues.push('仍含 EXIF 信息');
    if (report.hasIccProfile) issues.push('仍含色彩配置文件');
    if (report.hasThumbnail) issues.push('仍含内嵌缩略图');
    return { ok: issues.length === 0, issues: issues };
  }

  var EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };
  var MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

  function cleanImage(input, filename) {
    var bytes = toU8(input);
    var result = scan(bytes, filename, true);
    var report = result.report;
    if (report.format === 'unsupported') {
      var err = new Error(report.unsupportedReason);
      err.code = 'unsupported';
      err.report = report;
      throw err;
    }
    var cleaned = result.cleaned;
    // 清理后立刻复查：重新解析清理后的字节，只报告真正验证过的结果
    var after = parseImage(cleaned, null);
    var verification = verifyReport(after);
    return {
      bytes: cleaned,
      format: report.format,
      ext: EXT[report.format],
      mime: MIME[report.format],
      originalSize: bytes.length,
      cleanedSize: cleaned.length,
      savedBytes: bytes.length - cleaned.length,
      reportBefore: report,
      reportAfter: after,
      verified: verification.ok,
      verificationIssues: verification.issues,
      orientationPreserved: report.orientation == null || report.orientation === 1 ||
                            after.orientation === report.orientation,
      warnings: report.warnings || []
    };
  }

  /* 给 UI 用的人话清单：[{level, label, detail}]，level: danger/warn/info/ok */
  function summarizeReport(report) {
    var items = [];
    if (report.format === 'unsupported') {
      items.push({ level: 'danger', label: '不支持的格式', detail: report.unsupportedReason || '' });
      return items;
    }
    if (report.hasGPS) {
      items.push({ level: 'danger', label: '含 GPS 定位', detail: '精确到可以反查拍摄地址，发原图前必须清掉（这里不显示坐标）' });
    }
    if (report.hasMotionPhoto) {
      items.push({ level: 'danger', label: '动态照片/附带视频', detail: '文件里还藏着一段视频或附带数据，清理时会一并去掉' });
    } else if (report.trailingBytes > 0) {
      items.push({ level: 'warn', label: '文件尾有附带数据', detail: '图片结尾之后还藏了 ' + report.trailingBytes + ' 字节，清理时会截掉' });
    }
    var when = report.datetimeOriginal || report.datetime;
    if (when) items.push({ level: 'warn', label: '拍摄时间', detail: when });
    if (report.make || report.model) {
      items.push({ level: 'warn', label: '手机/相机型号', detail: [report.make, report.model].filter(Boolean).join(' ') });
    }
    if (report.software) items.push({ level: 'warn', label: '软件/修图痕迹', detail: report.software });
    if (report.identifiers && report.identifiers.length) {
      items.push({
        level: 'warn', label: '标识信息',
        detail: report.identifiers.map(function (x) { return x.label; }).join('、') + '（具体内容已隐藏）'
      });
    }
    if (report.hasXmp) items.push({ level: 'warn', label: '含 XMP 扩展信息', detail: '可能包含位置、修图记录等' });
    if (report.textChunks && report.textChunks.length) {
      items.push({ level: 'warn', label: '含文本信息', detail: report.textChunks.join('、') });
    }
    if (report.hasComment) items.push({ level: 'warn', label: '含注释/说明文字', detail: '' });
    if (report.hasCredentials) items.push({ level: 'warn', label: '含来源凭证（C2PA）', detail: '可能记录生成/编辑来源' });
    if (report.hasThumbnail) items.push({ level: 'info', label: '含内嵌缩略图', detail: '清理时会随 EXIF 一起去掉' });
    if (report.hasIccProfile) items.push({ level: 'info', label: '含色彩配置文件', detail: '可能带厂商信息，清理时一并去掉' });
    if (report.filenameHasDateTime) {
      items.push({ level: 'warn', label: '文件名含日期时间', detail: '清理后会改成 photo-clean 开头的中性文件名' });
    }
    if (!items.length) {
      items.push({ level: 'ok', label: '未发现隐藏信息', detail: '没查到定位、时间、型号等；清理一遍再复查更稳妥' });
    }
    return items;
  }

  var api = {
    parseImage: parseImage,
    cleanImage: cleanImage,
    summarizeReport: summarizeReport,
    verifyReport: verifyReport,
    filenameHasDateTime: filenameHasDateTime,
    detectFormat: function (input) { return detectFormat(toU8(input)); },
    _buildOrientationOnlyTiff: buildOrientationOnlyTiff,
    _parseTiff: parseTiff
  };

  global.PhotoPrivacy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
