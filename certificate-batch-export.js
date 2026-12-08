/*
 * certificate-batch-export.js
 *
 * Batch export for the Shahadaty certificate register.
 *
 * Takes a list of certificate numbers and produces one ZIP holding, per
 * certificate, a PDF (print) and a PNG (WhatsApp). Both files are rasterised
 * from the live certificate.html print view, so the exported document is the
 * same template the platform already shows, with its QR code and certificate
 * number rendered on it.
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
  var frameLib = { promise: null };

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
  /* The hidden certificate frame                                        */
  /* ------------------------------------------------------------------ */

  function createFrame(options) {
    var frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.title = 'قالب الشهادة';
    // Kept in the layout (a hidden frame paints blank) but far outside the viewport.
    frame.style.cssText = 'position:fixed;top:0;left:-20000px;width:1024px;height:724px;border:0;pointer-events:none;';
    frame.src = options.certificatePage + '?id=' + encodeURIComponent(options.firstId) +
      '&template=' + encodeURIComponent(options.template) + '&embed=1';
    document.body.appendChild(frame);
    return frame;
  }

  function waitForFrameApi(frame, timeoutMs) {
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      function poll() {
        var win, doc;
        try {
          win = frame.contentWindow;
          doc = frame.contentDocument || (win && win.document);
        } catch (err) {
          reject(new Error('تعذر الوصول إلى صفحة الشهادة داخل الإطار.'));
          return;
        }
        if (win && doc && win.ShahadatyCertificate && win.ShahadatyCertificate.version) {
          resolve({ win: win, doc: doc, api: win.ShahadatyCertificate });
          return;
        }
        if (Date.now() - started > timeoutMs) {
          reject(new Error('لم تُحمّل صفحة الشهادة في الوقت المتوقع. تحقق من الاتصال ثم أعد المحاولة.'));
          return;
        }
        setTimeout(poll, 120);
      }
      poll();
    });
  }

  function ensureFrameLibrary(ctx) {
    if (ctx.win.htmlToImage && ctx.win.htmlToImage.toPng) return Promise.resolve(ctx.win.htmlToImage);
    if (!frameLib.promise || frameLib.doc !== ctx.doc) {
      frameLib = { doc: ctx.doc, promise: loadScriptIn(ctx.doc, CDN.htmlToImage) };
    }
    return frameLib.promise.then(function () {
      if (!ctx.win.htmlToImage || !ctx.win.htmlToImage.toPng) {
        throw new Error('تعذر تهيئة محرك تصوير الشهادة.');
      }
      return ctx.win.htmlToImage;
    });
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

  function embedFonts(doc) {
    var link = doc.querySelector('link[href*="fonts.googleapis.com"]');
    if (!link || !link.href) return Promise.resolve('');
    return fetch(link.href, { credentials: 'omit' }).then(function (res) {
      if (!res.ok) throw new Error('font_css_' + res.status);
      return res.text();
    }).then(function (css) {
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
  /* Capture and file building                                           */
  /* ------------------------------------------------------------------ */

  function captureCertificate(ctx) {
    var doc = ctx.doc;
    var el = doc.querySelector('.cert-container');
    if (!el) return Promise.reject(new Error('لم يتم العثور على إطار الشهادة في القالب.'));
    var rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return Promise.reject(new Error('إطار الشهادة غير مرئي داخل القالب.'));
    var shotOptions = {
      pixelRatio: ctx.options.captureRatio,
      backgroundColor: '#ffffff',
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      style: { margin: '0', boxShadow: 'none', borderRadius: '0' }
    };
    if (ctx.fontCss) shotOptions.fontEmbedCSS = ctx.fontCss;
    return ctx.win.htmlToImage.toPng(el, shotOptions).then(function (dataUrl) {
      return {
        dataUrl: dataUrl,
        width: Math.round(rect.width * ctx.options.captureRatio),
        height: Math.round(rect.height * ctx.options.captureRatio)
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
    var jpeg = paint(image, width, height).toDataURL('image/jpeg', options.pdfJpegQuality);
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
    var ctx = null;

    function teardown() {
      if (frame && frame.parentNode) frame.parentNode.removeChild(frame);
      frame = null;
      ctx = null;
      frameLib = { promise: null };
    }

    return Promise.resolve()
      .then(function () {
        emit();
        return loadParentLibraries();
      })
      .then(function (libs) {
        frame = createFrame({
          certificatePage: opts.certificatePage,
          template: opts.template,
          firstId: list[0].certNumber
        });
        return waitForFrameApi(frame, opts.itemTimeoutMs).then(function (ready) {
          ctx = {
            win: ready.win,
            doc: ready.doc,
            api: ready.api,
            options: opts
          };
          return ensureFrameLibrary(ctx).then(function () {
            return withTimeout(embedFonts(ctx.doc), 25000, 'font_embed_timeout')
              .catch(function () { return ''; })
              .then(function (fontCss) {
                ctx.fontCss = fontCss || '';
                state.fontsEmbedded = ctx.fontCss.indexOf('data:') !== -1;
                return libs;
              });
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
            state.index = position + 1;
            state.current = item;
            state.phase = 'rendering';
            emit();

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

            return withTimeout(
              ctx.api.render(item.certNumber),
              opts.itemTimeoutMs,
              'انتهت مهلة تجهيز الشهادة.'
            ).then(function (meta) {
              if (meta) {
                row.name = row.name || meta.name;
                row.course = row.course || meta.course;
                row.status = row.status || meta.status;
                row.issueDate = row.issueDate || meta.issueDate;
              }
              state.phase = 'capturing';
              emit();
              return withTimeout(
                captureCertificate(ctx),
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
    version: 1,
    run: run,
    safePart: safePart
  };
}(window));
