/*
 * certificate-batch-export.js
 *
 * Batch export for the Shahadaty certificate register.
 *
 * Takes a list of certificate numbers and produces one ZIP holding, per
 * certificate, a PDF (print) and a PNG (WhatsApp). Each file is the certificate
 * as the platform already renders it, with its QR code and certificate number
 * on it, named after the trainee and the certificate number.
 *
 * How it works: certificate.html is loaded into a hidden same-origin frame,
 * one certificate at a time. The frame's own code fetches the record and fills
 * the template; this module then tidies the frame for capture (no toolbar, no
 * page padding), redraws the QR at a higher resolution so it scans, captures
 * the certificate with html-to-image, builds the PDF with jsPDF and the PNG
 * with canvas, and packs the batch with JSZip. The certificate template itself
 * is not modified.
 *
 * Everything runs in the browser. The helper libraries (html-to-image, jsPDF,
 * JSZip) are fetched from jsDelivr the first time an export starts, so the
 * register page stays light for users who never export.
 *
 * The module is UI-agnostic: it reports progress through callbacks and returns
 * the finished ZIP as a Blob. institution-workspace.html owns the modal.
 */
(function (global) {
  'use strict';

  var CDN = {
    htmlToImage: 'https://cdn.jsdelivr.net/npm/html-to-image@1.11.11/dist/html-to-image.js',
    jsPDF: 'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js',
    JSZip: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js'
  };

  var DEFAULTS = {
    certificatePage: 'certificate.html',
    template: 'uploaded-2-html',
    format: 'both',              // 'both' | 'pdf' | 'png'
    captureRatio: 2.5,           // 2.5 x 1024px = 2560px wide, ~219 DPI on A4 landscape
    whatsappWidth: 2560,         // PNG width for sharing (full capture width, keeps the QR crisp)
    pdfJpegQuality: 0.92,
    itemTimeoutMs: 60000,
    pageWidthMm: 297,
    pageHeightMm: 210
  };

  var parentLibs = { promise: null, jsPDF: null, JSZip: null };

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function withTimeout(promise, ms, message) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error(message)); }, ms);
      promise.then(function (value) {
        clearTimeout(timer); resolve(value);
      }, function (err) {
        clearTimeout(timer); reject(err);
      });
    });
  }

  function loadScriptIn(doc, url) {
    return new Promise(function (resolve, reject) {
      var existing = doc.querySelector('script[data-src="' + url + '"]');
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', function () { resolve(); });
        existing.addEventListener('error', function () { reject(new Error('library_failed')); });
        return;
      }
      var script = doc.createElement('script');
      script.src = url;
      script.async = true;
      script.setAttribute('data-src', url);
      script.addEventListener('load', function () { script.dataset.loaded = '1'; resolve(); });
      script.addEventListener('error', function () {
        reject(new Error('تعذر تحميل مكتبة مساعدة (' + url + '). تحقق من الاتصال بالإنترنت ثم أعد المحاولة.'));
      });
      (doc.head || doc.documentElement).appendChild(script);
    });
  }

  function loadParentLibraries() {
    if (parentLibs.promise) return parentLibs.promise;
    parentLibs.promise = loadScriptIn(document, CDN.jsPDF)
      .then(function () { return loadScriptIn(document, CDN.JSZip); })
      .then(function () {
        var jspdf = global.jspdf && global.jspdf.jsPDF;
        if (!jspdf) throw new Error('تعذر تهيئة مكتبة إنشاء ملفات PDF.');
        if (!global.JSZip) throw new Error('تعذر تهيئة مكتبة ضغط الملفات.');
        parentLibs.jsPDF = jspdf;
        parentLibs.JSZip = global.JSZip;
        return parentLibs;
      })
      .catch(function (err) {
        parentLibs.promise = null;
        throw err;
      });
    return parentLibs.promise;
  }

  /* ------------------------------------------------------------------ */
  /* Filenames                                                           */
  /* ------------------------------------------------------------------ */

  function safePart(value, fallback) {
    var text = String(value == null ? '' : value)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 70);
    return text || fallback;
  }

  function fileStem(item) {
    var number = safePart(item.certNumber, 'certificate');
    var name = safePart(item.name, '');
    return name ? number + '_' + name : number;
  }

  function uniqueName(taken, stem, ext) {
    var candidate = stem + '.' + ext;
    var index = 2;
    while (taken[candidate]) {
      candidate = stem + '-' + index + '.' + ext;
      index += 1;
    }
    taken[candidate] = true;
    return candidate;
  }

  function localStamp(date) {
    function pad(n) { return String(n).padStart(2, '0'); }
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  function zipFileName(now) {
    return 'shahadaty-certificates-' + localStamp(now) + '.zip';
  }

  /* ------------------------------------------------------------------ */
  /* Web fonts                                                           */
  /* ------------------------------------------------------------------ */

  // The certificate renders in Google fonts that only exist as a stylesheet.
  // A serialised SVG cannot fetch them, so without this every export would
  // silently fall back to whatever Arabic face the machine has installed.
  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(String(reader.result)); };
      reader.onerror = function () { reject(new Error('font_read_failed')); };
      reader.readAsDataURL(blob);
    });
  }

  function inlineFontUrls(css, map) {
    return css.replace(/url\(\s*['"]?(https:\/\/[^'")]+)['"]?\s*\)/g, function (match, url) {
      return map && map[url] ? 'url(' + map[url] + ')' : match;
    });
  }

  // The certificate page links Google Fonts twice: a preconnect hint whose href
  // is only the host, and the stylesheet that actually carries the font faces.
  // Taking the first link that mentions the host fetches the preconnect target,
  // which returns no CSS, and the export then silently falls back to a system
  // font. Pick the stylesheet links specifically.
  function fontStylesheetHrefs(doc) {
    var hrefs = [];
    var links = doc.querySelectorAll('link[href]');
    for (var i = 0; i < links.length; i += 1) {
      var href = links[i].href || '';
      if (href.indexOf('fonts.googleapis.com') === -1) continue;
      if ((links[i].rel || '').toLowerCase().indexOf('stylesheet') === -1) continue;
      if (hrefs.indexOf(href) === -1) hrefs.push(href);
    }
    return hrefs;
  }

  function embedFonts(doc) {
    var hrefs = fontStylesheetHrefs(doc);
    if (!hrefs.length) return Promise.resolve('');
    return Promise.all(hrefs.map(function (href) {
      return fetch(href, { credentials: 'omit' }).then(function (res) {
        if (!res.ok) throw new Error('font_css_' + res.status);
        return res.text();
      }).catch(function () { return ''; });
    })).then(function (parts) {
      var css = parts.filter(function (part) { return !!part; }).join('\n');
      if (!css) return '';
      var urls = [];
      css.replace(/url\(\s*['"]?(https:\/\/[^'")]+)['"]?\s*\)/g, function (match, url) {
        if (urls.indexOf(url) === -1) urls.push(url);
        return match;
      });
      if (!urls.length) return '';
      return Promise.all(urls.map(function (url) {
        return fetch(url, { credentials: 'omit' })
          .then(function (r) { return r.ok ? r.blob() : Promise.reject(new Error('font_' + r.status)); })
          .then(blobToDataUrl)
          .then(function (dataUrl) { return { url: url, dataUrl: dataUrl }; })
          .catch(function () { return { url: url, dataUrl: null }; });
      })).then(function (pairs) {
        var map = {};
        pairs.forEach(function (pair) { if (pair.dataUrl) map[pair.url] = pair.dataUrl; });
        return inlineFontUrls(css, map);
      });
    }).catch(function () {
      return '';
    });
  }

  /* ------------------------------------------------------------------ */
  /* The hidden certificate frame                                        */
  /* ------------------------------------------------------------------ */

  function createFrame() {
    var frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.title = 'قالب الشهادة';
    // Kept in the layout (a hidden frame paints blank) but far outside the viewport.
    frame.style.cssText = 'position:fixed;top:0;left:-20000px;width:1024px;height:724px;border:0;pointer-events:none;';
    document.body.appendChild(frame);
    return frame;
  }

  function certificateUrl(options, certNumber) {
    return options.certificatePage + '?id=' + encodeURIComponent(certNumber) +
      '&template=' + encodeURIComponent(options.template);
  }

  function loadFrame(frame, url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = null;
      function finish(err) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        frame.removeEventListener('load', onLoad);
        if (err) reject(err); else resolve();
      }
      function onLoad() { finish(null); }
      frame.addEventListener('load', onLoad);
      timer = setTimeout(function () {
        finish(new Error('انتهت مهلة تحميل صفحة الشهادة. تحقق من الاتصال ثم أعد المحاولة.'));
      }, timeoutMs);
      frame.src = url;
    });
  }

  function frameDocuments(frame) {
    var win = frame.contentWindow;
    var doc = frame.contentDocument || (win && win.document);
    if (!win || !doc) throw new Error('تعذر الوصول إلى صفحة الشهادة داخل الإطار.');
    return { win: win, doc: doc };
  }

  // The template fetches its record and fills the DOM itself; wait until the
  // number on the page is the one we asked for and the fonts are in.
  function waitForRendered(doc, certNumber, timeoutMs) {
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      function poll() {
        var numberEl = doc.querySelector('.font-mono.text-sm.font-extrabold');
        var errorHeading = doc.querySelector('main h2');
        if (errorHeading && /تعذر عرض الشهادة/.test(errorHeading.textContent || '')) {
          var detail = doc.querySelector('main p');
          reject(new Error((detail && detail.textContent) || 'تعذر عرض الشهادة.'));
          return;
        }
        var shown = numberEl ? String(numberEl.textContent || '').trim() : '';
        var fontsReady = !doc.fonts || doc.fonts.status === 'loaded';
        if (shown === certNumber && fontsReady) {
          requestAnimationFrame(function () { requestAnimationFrame(resolve); });
          return;
        }
        if (Date.now() - started > timeoutMs) {
          reject(new Error('لم تُجهّز بيانات الشهادة في الوقت المتوقع.'));
          return;
        }
        setTimeout(poll, 100);
      }
      poll();
    });
  }

  // Show the certificate itself: no toolbar, no page padding, white page.
  function applyEmbedStyles(doc) {
    var style = doc.createElement('style');
    style.textContent = 'body{padding:0!important;min-height:0!important;background:#fff!important;display:block!important}' +
      '.no-print{display:none!important}';
    (doc.head || doc.documentElement).appendChild(style);
  }

  // The template draws its QR on a 52px canvas for ~45 cells, which is too
  // coarse to scan once printed or shared. Redraw the same link at 256px and
  // let CSS scale it back into the same 56px box.
  function upgradeQr(win, doc) {
    var box = [].slice.call(doc.querySelectorAll('div')).filter(function (el) {
      return el.classList.contains('w-16') && el.classList.contains('h-16') && el.classList.contains('bg-[#0c2d4e]');
    })[0];
    if (!box || !win.QRCode) return false;
    box.innerHTML = '<div id="batch-export-qr" style="width:56px;height:56px;margin:auto;background:#fff;padding:2px"></div>';
    var host = doc.getElementById('batch-export-qr');
    if (!host) return false;
    /* eslint-disable no-new */
    new win.QRCode(host, {
      text: win.location.href,
      width: 256,
      height: 256,
      colorDark: '#0c2d4e',
      colorLight: '#ffffff',
      correctLevel: win.QRCode.CorrectLevel.M
    });
    [].slice.call(host.querySelectorAll('canvas,img')).forEach(function (el) {
      el.style.width = '100%';
      el.style.height = '100%';
    });
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Capture and file building                                           */
  /* ------------------------------------------------------------------ */

  function ensureFrameLibrary(win, doc) {
    if (win.htmlToImage && win.htmlToImage.toPng) return Promise.resolve(win.htmlToImage);
    return loadScriptIn(doc, CDN.htmlToImage).then(function () {
      if (!win.htmlToImage || !win.htmlToImage.toPng) {
        throw new Error('تعذر تهيئة محرك تصوير الشهادة.');
      }
      return win.htmlToImage;
    });
  }

  function captureCertificate(win, doc, options, fontCss) {
    var el = doc.querySelector('.cert-container');
    if (!el) return Promise.reject(new Error('لم يتم العثور على إطار الشهادة في القالب.'));
    var rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return Promise.reject(new Error('إطار الشهادة غير مرئي داخل القالب.'));
    var shotOptions = {
      pixelRatio: options.captureRatio,
      backgroundColor: '#ffffff',
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      style: { margin: '0', boxShadow: 'none', borderRadius: '0' }
    };
    if (fontCss) shotOptions.fontEmbedCSS = fontCss;
    return win.htmlToImage.toPng(el, shotOptions).then(function (dataUrl) {
      return {
        dataUrl: dataUrl,
        width: Math.round(rect.width * options.captureRatio),
        height: Math.round(rect.height * options.captureRatio)
      };
    });
  }

  function loadImage(dataUrl) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      image.onload = function () { resolve(image); };
      image.onerror = function () { reject(new Error('تعذر قراءة صورة الشهادة بعد تصويرها.')); };
      image.src = dataUrl;
    });
  }

  function paint(image, width, height) {
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    return canvas;
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      if (canvas.toBlob) {
        canvas.toBlob(function (blob) {
          if (blob) resolve(blob);
          else reject(new Error('تعذر ترميز صورة الشهادة.'));
        }, type, quality);
        return;
      }
      try {
        var dataUrl = canvas.toDataURL(type, quality);
        var binary = atob(dataUrl.split(',')[1]);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        resolve(new Blob([bytes], { type: type }));
      } catch (err) {
        reject(err);
      }
    });
  }

  function release(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
  }

  function buildPdf(jsPDF, image, width, height, options) {
    var pdf = new jsPDF({
      orientation: 'landscape',
      unit: 'mm',
      format: 'a4',
      compress: true
    });
    // The template is exactly A4 landscape (1024 x 724 = 1.4142), so the page
    // is filled edge to edge with no margins and nothing cropped.
    var jpegCanvas = paint(image, width, height);
    var jpeg = jpegCanvas.toDataURL('image/jpeg', options.pdfJpegQuality);
    release(jpegCanvas);
    pdf.addImage(jpeg, 'JPEG', 0, 0, options.pageWidthMm, options.pageHeightMm, undefined, 'FAST');
    return pdf.output('blob');
  }

  function buildPng(image, width, height, options) {
    var targetWidth = Math.min(options.whatsappWidth, width);
    var targetHeight = Math.round(height * (targetWidth / width));
    var canvas = paint(image, targetWidth, targetHeight);
    return canvasToBlob(canvas, 'image/png').then(function (blob) {
      release(canvas);
      return blob;
    }, function (err) {
      release(canvas);
      throw err;
    });
  }

  /* ------------------------------------------------------------------ */
  /* Manifest and readme                                                 */
  /* ------------------------------------------------------------------ */

  function csvCell(value) {
    var text = value == null ? '' : String(value);
    if (/[",\n\r]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
    return text;
  }

  function buildManifest(rows) {
    var header = ['cert_number', 'trainee_name', 'course', 'issue_date', 'status', 'pdf_file', 'png_file', 'result', 'note'];
    var lines = [header.join(',')];
    rows.forEach(function (row) {
      lines.push([
        csvCell(row.certNumber),
        csvCell(row.name),
        csvCell(row.course),
        csvCell(row.issueDate),
        csvCell(row.status),
        csvCell(row.pdfFile),
        csvCell(row.pngFile),
        csvCell(row.ok ? 'ok' : 'failed'),
        csvCell(row.note)
      ].join(','));
    });
    // BOM so Excel opens the Arabic columns correctly.
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  function buildReadme(count, now, format) {
    var lines = [
      'ملف تصدير الشهادات — منصة شهادتي',
      '',
      'عدد الشهادات: ' + count,
      'تاريخ التصدير: ' + localStamp(now),
      'الصيغة: ' + (format === 'pdf' ? 'PDF فقط' : format === 'png' ? 'PNG فقط' : 'PDF للطباعة + PNG للواتساب'),
      '',
      'كل شهادة تحمل رقمها ورموز التحقق (QR) الخاص بها.',
      'اسم كل ملف يتكون من رقم الشهادة ثم اسم المتدرب.',
      'ملف manifest.csv يسرد كل شهادة مع أسماء ملفاتها وحالة التصدير.',
      '',
      'تم إنشاء هذا الملف داخل المتصفح من سجل شهادات المؤسسة.'
    ];
    return lines.join('\r\n') + '\r\n';
  }

  /* ------------------------------------------------------------------ */
  /* Runner                                                              */
  /* ------------------------------------------------------------------ */

  function normalize(items) {
    return (items || []).map(function (item) {
      return {
        certNumber: String(item.certNumber || item.cert_number || '').trim(),
        name: item.name || item.student_name || '',
        course: item.course || '',
        issueDate: item.issueDate || item.issue_date || '',
        status: item.status || ''
      };
    }).filter(function (item) { return item.certNumber; });
  }

  function run(items, options) {
    var opts = Object.assign({}, DEFAULTS, options || {});
    var list = normalize(items);
    if (!list.length) return Promise.reject(new Error('لم يتم تحديد أي شهادة للتصدير.'));

    var state = {
      total: list.length,
      index: 0,
      done: 0,
      failed: 0,
      phase: 'preparing',
      current: null,
      cancelled: false,
      fontsEmbedded: false,
      failures: []
    };
    var cancelRequested = false;
    var controller = {
      cancel: function () { cancelRequested = true; state.cancelled = true; }
    };

    function emit(extra) {
      if (typeof opts.onProgress !== 'function') return;
      opts.onProgress(Object.assign({
        total: state.total,
        index: state.index,
        done: state.done,
        failed: state.failed,
        phase: state.phase,
        current: state.current,
        cancelled: state.cancelled,
        failures: state.failures.slice()
      }, extra || {}));
    }

    if (typeof opts.onStart === 'function') opts.onStart(controller);

    var frame = null;
    var fontCss = null;

    function teardown() {
      if (frame && frame.parentNode) frame.parentNode.removeChild(frame);
      frame = null;
    }

    function prepareItem(item, position) {
      state.index = position + 1;
      state.current = item;
      state.phase = 'rendering';
      emit();
      return loadFrame(frame, certificateUrl(opts, item.certNumber), opts.itemTimeoutMs)
        .then(function () {
          var refs = frameDocuments(frame);
          return withTimeout(waitForRendered(refs.doc, item.certNumber, opts.itemTimeoutMs), opts.itemTimeoutMs,
            'انتهت مهلة تجهيز بيانات الشهادة.')
            .then(function () { return refs; });
        })
        .then(function (refs) {
          applyEmbedStyles(refs.doc);
          upgradeQr(refs.win, refs.doc);
          return ensureFrameLibrary(refs.win, refs.doc).then(function () { return refs; });
        });
    }

    return Promise.resolve()
      .then(function () {
        emit();
        return loadParentLibraries();
      })
      .then(function (libs) {
        frame = createFrame();
        return loadFrame(frame, certificateUrl(opts, list[0].certNumber), opts.itemTimeoutMs).then(function () {
          var refs = frameDocuments(frame);
          return withTimeout(embedFonts(refs.doc), 25000, 'font_embed_timeout')
            .catch(function () { return ''; })
            .then(function (css) {
              fontCss = css || '';
              state.fontsEmbedded = fontCss.indexOf('data:') !== -1;
              return libs;
            });
        });
      })
      .then(function (libs) {
        var zip = new libs.JSZip();
        var taken = {};
        var manifestRows = [];
        var chain = Promise.resolve();

        list.forEach(function (item, position) {
          chain = chain.then(function () {
            if (cancelRequested) return null;

            var row = {
              certNumber: item.certNumber,
              name: item.name,
              course: item.course,
              issueDate: item.issueDate,
              status: item.status,
              pdfFile: '',
              pngFile: '',
              ok: false,
              note: ''
            };

            return prepareItem(item, position).then(function (refs) {
              state.phase = 'capturing';
              emit();
              return withTimeout(
                captureCertificate(refs.win, refs.doc, opts, fontCss),
                opts.itemTimeoutMs,
                'انتهت مهلة تصوير الشهادة.'
              );
            }).then(function (shot) {
              return loadImage(shot.dataUrl).then(function (image) {
                var stem = fileStem(row);
                var tasks = [];
                if (opts.format !== 'png') {
                  var pdfBlob = buildPdf(libs.jsPDF, image, shot.width, shot.height, opts);
                  var pdfName = uniqueName(taken, stem, 'pdf');
                  zip.file(pdfName, pdfBlob);
                  row.pdfFile = pdfName;
                }
                if (opts.format !== 'pdf') {
                  tasks.push(buildPng(image, shot.width, shot.height, opts).then(function (pngBlob) {
                    var pngName = uniqueName(taken, stem, 'png');
                    zip.file(pngName, pngBlob);
                    row.pngFile = pngName;
                  }));
                }
                return Promise.all(tasks);
              });
            }).then(function () {
              row.ok = true;
              state.done += 1;
              manifestRows.push(row);
              state.phase = 'running';
              emit();
            }).catch(function (err) {
              row.ok = false;
              row.note = (err && err.message) ? err.message : 'خطأ غير معروف';
              state.failed += 1;
              state.failures.push({ certNumber: row.certNumber, name: row.name, message: row.note });
              manifestRows.push(row);
              if (typeof opts.onItemError === 'function') {
                opts.onItemError({ certNumber: row.certNumber, name: row.name, message: row.note });
              }
              emit();
            }).then(function () {
              // Yield to the browser between certificates so the page stays usable.
              return sleep(0);
            });
          });
        });

        return chain.then(function () {
          state.phase = 'packaging';
          state.current = null;
          emit();
          if (!state.done) {
            var reason = cancelRequested
              ? 'تم إيقاف التصدير قبل إنشاء أي ملف.'
              : 'لم ينجح تصدير أي شهادة.';
            var failure = new Error(reason);
            failure.failures = state.failures.slice();
            throw failure;
          }
          var now = new Date();
          zip.file('manifest.csv', buildManifest(manifestRows));
          zip.file('README.txt', buildReadme(state.done, now, opts.format));
          return zip.generateAsync({ type: 'blob', compression: 'STORE' }).then(function (blob) {
            state.phase = 'done';
            emit();
            return {
              blob: blob,
              zipName: zipFileName(now),
              total: state.total,
              succeeded: state.done,
              failed: state.failed,
              failures: state.failures.slice(),
              cancelled: cancelRequested,
              format: opts.format,
              fontsEmbedded: !!state.fontsEmbedded
            };
          });
        });
      })
      .then(function (result) {
        teardown();
        return result;
      }, function (err) {
        teardown();
        throw err;
      });
  }

  global.CertificateBatchExport = {
    version: 2,
    run: run,
    safePart: safePart
  };
}(window));
