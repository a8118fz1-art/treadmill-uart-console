/*
 * serial.js — UART 連線層
 * 提供統一的 LINK 介面，後端可切換為 Web Serial 實體串列埠或內建模擬器。
 */
(function (global) {
  'use strict';

  function nowMs() { return Date.now(); }

  // ── Web Serial 後端 ────────────────────────────────────────
  function SerialBackend() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.readLoop = null;
    this.closing = false;
  }

  SerialBackend.isSupported = function () {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  };

  SerialBackend.prototype.requestPort = function () {
    return navigator.serial.requestPort();
  };

  SerialBackend.prototype.open = function (opts, onData, onClose) {
    var self = this;
    this.closing = false;
    var port = opts.port;

    return port.open({
      baudRate: opts.baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
      bufferSize: 1024
    }).then(function () {
      self.port = port;
      self.writer = port.writable.getWriter();
      self.readLoop = self._read(onData, onClose);
      return port.getInfo ? port.getInfo() : {};
    });
  };

  SerialBackend.prototype._read = function (onData, onClose) {
    var self = this;
    return (async function () {
      try {
        while (self.port && self.port.readable && !self.closing) {
          self.reader = self.port.readable.getReader();
          try {
            while (true) {
              var res = await self.reader.read();
              if (res.done) break;
              if (res.value && res.value.length) onData(res.value);
            }
          } catch (err) {
            if (!self.closing) onClose('讀取錯誤：' + (err && err.message ? err.message : err));
            break;
          } finally {
            try { self.reader.releaseLock(); } catch (e) {}
            self.reader = null;
          }
        }
      } finally {
        if (!self.closing) onClose('連線中斷');
      }
    })();
  };

  SerialBackend.prototype.write = function (bytes) {
    if (!this.writer) return Promise.reject(new Error('尚未連線'));
    return this.writer.write(bytes);
  };

  SerialBackend.prototype.close = function () {
    var self = this;
    this.closing = true;
    var chain = Promise.resolve();
    if (this.reader) {
      chain = chain.then(function () { return self.reader.cancel().catch(function () {}); });
    }
    return chain
      .then(function () { return self.readLoop; })
      .catch(function () {})
      .then(function () {
        if (self.writer) {
          try { self.writer.releaseLock(); } catch (e) {}
          self.writer = null;
        }
        if (self.port) {
          var p = self.port;
          self.port = null;
          return p.close().catch(function () {});
        }
      });
  };

  // ── CP2102 WebUSB 後端（Android 用） ──────────────────────
  /*
   * Android 版 Chrome 的 Web Serial 只列藍牙序列埠，不列 USB 轉 TTL，
   * 所以在 Android 上改用 WebUSB 直接驅動 Silicon Labs CP210x 晶片。
   * 控制命令依 Silicon Labs AN571（CP210x Virtual COM Interface）。
   */
  var CP210X = {
    VID: 0x10C4,
    PIDS: [0xEA60, 0xEA70, 0xEA71],   // CP2102/CP2104/CP2109、CP2105、CP2108
    IFC_ENABLE: 0x00,
    SET_LINE_CTL: 0x03,
    SET_MHS: 0x07,
    PURGE: 0x12,
    SET_BAUDRATE: 0x1E
  };

  function Cp210xBackend() {
    this.device = null;
    this.ifc = 0;
    this.epIn = 1;
    this.epOut = 1;
    this.closing = false;
    this.readLoop = null;
  }

  Cp210xBackend.isSupported = function () {
    return typeof navigator !== 'undefined' && 'usb' in navigator;
  };

  Cp210xBackend.requestPort = function () {
    return navigator.usb.requestDevice({
      filters: CP210X.PIDS.map(function (pid) { return { vendorId: CP210X.VID, productId: pid }; })
    });
  };

  Cp210xBackend.prototype._ctl = function (request, value, data) {
    var setup = { requestType: 'vendor', recipient: 'interface', request: request, value: value, index: this.ifc };
    return this.device.controlTransferOut(setup, data);
  };

  Cp210xBackend.prototype.open = function (opts, onData, onClose) {
    var self = this;
    var dev = opts.port;
    this.closing = false;
    return (dev.opened ? Promise.resolve() : dev.open())
      .then(function () { return dev.configuration ? null : dev.selectConfiguration(1); })
      .then(function () {
        // 找第一個有 bulk IN / OUT 端點的介面
        var found = null;
        dev.configuration.interfaces.forEach(function (itf) {
          if (found) return;
          var alt = itf.alternates[0];
          var ins = alt.endpoints.filter(function (e) { return e.type === 'bulk' && e.direction === 'in'; });
          var outs = alt.endpoints.filter(function (e) { return e.type === 'bulk' && e.direction === 'out'; });
          if (ins.length && outs.length) found = { n: itf.interfaceNumber, i: ins[0].endpointNumber, o: outs[0].endpointNumber };
        });
        if (!found) throw new Error('找不到 CP210x 的資料端點');
        self.ifc = found.n; self.epIn = found.i; self.epOut = found.o;
        self.device = dev;
        return dev.claimInterface(self.ifc);
      })
      .then(function () { return self._ctl(CP210X.IFC_ENABLE, 0x0001); })
      .then(function () {
        var b = new ArrayBuffer(4);
        new DataView(b).setUint32(0, opts.baudRate, true);
        return self._ctl(CP210X.SET_BAUDRATE, 0, b);
      })
      .then(function () { return self._ctl(CP210X.SET_LINE_CTL, 0x0800); })   // 8 data、無同位、1 stop
      .then(function () { return self._ctl(CP210X.SET_MHS, 0x0303); })        // DTR、RTS 拉起
      .then(function () { return self._ctl(CP210X.PURGE, 0x000F); })
      .then(function () {
        self.readLoop = self._read(onData, onClose);
        return { usbVendorId: dev.vendorId, usbProductId: dev.productId, product: dev.productName };
      })
      .catch(function (err) {
        try { dev.close(); } catch (e) {}
        self.device = null;
        throw err;
      });
  };

  Cp210xBackend.prototype._read = function (onData, onClose) {
    var self = this;
    return (async function () {
      try {
        while (self.device && !self.closing) {
          var res = await self.device.transferIn(self.epIn, 64);
          if (res.status === 'stall') { await self.device.clearHalt('in', self.epIn); continue; }
          if (res.data && res.data.byteLength) {
            onData(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength));
          }
        }
      } catch (err) {
        if (!self.closing) onClose('USB 讀取中斷：' + (err && err.message ? err.message : err));
      }
    })();
  };

  Cp210xBackend.prototype.write = function (bytes) {
    if (!this.device) return Promise.reject(new Error('尚未連線'));
    return this.device.transferOut(this.epOut, bytes);
  };

  Cp210xBackend.prototype.close = function () {
    var self = this;
    var dev = this.device;
    this.closing = true;
    if (!dev) return Promise.resolve();
    return self._ctl(CP210X.IFC_ENABLE, 0x0000).catch(function () {})
      .then(function () { return dev.releaseInterface(self.ifc).catch(function () {}); })
      .then(function () { return dev.close().catch(function () {}); })
      .then(function () { self.device = null; });
  };

  // Android 上 Web Serial 不列 USB 轉 TTL，改走 WebUSB（CP210x）
  // Chrome 開「電腦版網站」時 UA 會偽裝成 Linux 桌機，所以「Linux + 觸控」也視為 Android。
  var USE_USB = typeof navigator !== 'undefined' && Cp210xBackend.isSupported() &&
                (/Android/i.test(navigator.userAgent) ||
                 (/Linux/i.test(navigator.userAgent) && navigator.maxTouchPoints > 0));

  // ── 模擬器後端（無硬體時開發用） ──────────────────────────
  function SimBackend() {
    this.device = null;
  }

  SimBackend.prototype.open = function (opts, onData) {
    this.device = new global.SimDevice({
      send: function (bytes) { onData(bytes); }
    });
    this.device.start();
    return Promise.resolve({ simulated: true });
  };

  SimBackend.prototype.write = function (bytes) {
    if (this.device) this.device.receive(bytes);
    return Promise.resolve();
  };

  SimBackend.prototype.close = function () {
    if (this.device) { this.device.stop(); this.device = null; }
    return Promise.resolve();
  };

  // ── LINK：對外統一介面 ────────────────────────────────────
  var LINK = {
    backend: null,
    kind: null,          // 'serial' | 'usb' | 'sim'
    useUsb: USE_USB,
    connected: false,
    baudRate: 9600,
    stats: { tx: 0, rx: 0, txBytes: 0, rxBytes: 0, badSum: 0, noise: 0, lastRxAt: 0 },
    handlers: { onData: function () {}, onStatus: function () {} },

    isSerialSupported: function () { return USE_USB || SerialBackend.isSupported(); },

    on: function (name, fn) { this.handlers[name] = fn; return this; },

    _status: function (state, msg) { this.handlers.onStatus(state, msg); },

    /** 讓使用者挑選串列埠（需由使用者手勢觸發） */
    pickPort: function () {
      if (USE_USB) return Cp210xBackend.requestPort();
      if (!SerialBackend.isSupported()) {
        return Promise.reject(new Error('此瀏覽器不支援 Web Serial API，請改用 Chrome / Edge 桌面版'));
      }
      return navigator.serial.requestPort();
    },

    connect: function (opts) {
      var self = this;
      if (this.connected) return Promise.resolve();
      opts = opts || {};
      this.kind = opts.simulate ? 'sim' : (USE_USB ? 'usb' : 'serial');
      this.baudRate = opts.baudRate || 9600;
      this.backend = this.kind === 'sim' ? new SimBackend()
                   : this.kind === 'usb' ? new Cp210xBackend() : new SerialBackend();
      this.stats = { tx: 0, rx: 0, txBytes: 0, rxBytes: 0, badSum: 0, noise: 0, lastRxAt: 0 };

      return this.backend.open(
        { port: opts.port, baudRate: this.baudRate },
        function (bytes) {
          self.stats.rxBytes += bytes.length;
          self.stats.lastRxAt = nowMs();
          self.handlers.onData(bytes);
        },
        function (reason) { self._onBackendClosed(reason); }
      ).then(function (info) {
        self.connected = true;
        self._status('connected', self.kind === 'sim' ? '模擬器已連線'
          : '已連線' + (self.kind === 'usb' ? '（USB CP210x）' : '') + ' @ ' + self.baudRate + ' bps');
        return info;
      }).catch(function (err) {
        self.backend = null;
        self.connected = false;
        self._status('error', err && err.message ? err.message : String(err));
        throw err;
      });
    },

    _onBackendClosed: function (reason) {
      if (!this.connected) return;
      this.connected = false;
      this.backend = null;
      this._status('disconnected', reason || '已離線');
    },

    disconnect: function () {
      var self = this;
      if (!this.backend) { this.connected = false; return Promise.resolve(); }
      var b = this.backend;
      this.connected = false;
      this.backend = null;
      return b.close().then(function () { self._status('disconnected', '已離線'); });
    },

    /** 送出原始位元組 */
    send: function (bytes) {
      if (!this.connected || !this.backend) return Promise.reject(new Error('尚未連線'));
      this.stats.tx++;
      this.stats.txBytes += bytes.length;
      return this.backend.write(bytes);
    },

    /** 取得模擬裝置（僅模擬模式） */
    sim: function () {
      return this.backend && this.backend.device ? this.backend.device : null;
    }
  };

  global.LINK = LINK;
})(window);
