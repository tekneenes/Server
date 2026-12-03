import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { setMaxAnisotropy, clearTextureCache } from './textures.js';
import { createMaterials, sharedGeoPool } from './materials.js';
import { buildExteriorCity } from './exterior.js';
import { buildDataCenter } from './building.js';
import { createNavigationController } from './controls.js';
import { createBlueprintController, getZoneKeyAt, getZoneNameAt } from './blueprint.js';
import { createDataCenterAudio } from './audio.js';

function detectSoftwareWebGL() {
  try {
    const probeCanvas = document.createElement('canvas');
    const gl = probeCanvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

function init() {
  const mount = document.getElementById('webgl-mount');
  const fallbackEl = document.getElementById('webgl-fallback');
  if (!mount) return;

  const isSoftwareGl = detectSoftwareWebGL();
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
  } catch {
    fallbackEl.hidden = false;
    return;
  }

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 1.5));
  renderer.setSize(mount.clientWidth || window.innerWidth, mount.clientHeight || window.innerHeight);
  renderer.shadowMap.enabled = !isSoftwareGl;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  mount.appendChild(renderer.domElement);

  setMaxAnisotropy(renderer.capabilities.getMaxAnisotropy());

  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    fallbackEl.hidden = false;
  });
  renderer.domElement.addEventListener('webglcontextrestored', () => {
    fallbackEl.hidden = true;
  });

  // Scene & Atmospheric Horizon
  const scene = new THREE.Scene();
  const skyColor = new THREE.Color(0x9bb0c4);
  scene.background = skyColor;
  scene.fog = new THREE.FogExp2(0x9bb0c4, 0.0068);

  // Studio / Outdoor Environment Reflections
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
  pmremGenerator.dispose();

  // Camera
  const aspect = (mount.clientWidth || window.innerWidth) / (mount.clientHeight || window.innerHeight);
  const camera = new THREE.PerspectiveCamera(58, aspect, 0.15, 280);
  camera.position.set(-28, 20, 34);

  // Warm / Cool Lighting Rig
  const hemiLight = new THREE.HemisphereLight(0xcbe4ff, 0x3b444f, 0.72);
  hemiLight.position.set(0, 50, 0);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfff1db, 1.85);
  sunLight.position.set(36, 48, 32);
  sunLight.castShadow = !isSoftwareGl;
  sunLight.shadow.mapSize.width = 1536;
  sunLight.shadow.mapSize.height = 1536;
  sunLight.shadow.camera.near = 5;
  sunLight.shadow.camera.far = 140;
  const d = 44;
  sunLight.shadow.camera.left = -d;
  sunLight.shadow.camera.right = d;
  sunLight.shadow.camera.top = d;
  sunLight.shadow.camera.bottom = -d;
  sunLight.shadow.bias = -0.0005;
  sunLight.shadow.normalBias = 0.02;
  scene.add(sunLight);

  // Cool rim / back fill light
  const fillLight = new THREE.DirectionalLight(0x93c5fd, 0.55);
  fillLight.position.set(-34, 24, -28);
  scene.add(fillLight);

  // Build World & Data Center (zone-controlled lighting lives inside buildDataCenter)
  const materials = createMaterials(isSoftwareGl);
  const colliders = [];
  const inspectables = [];
  const doors = [];
  const animatedFans = [];
  const animatedGates = [];

  const exterior = buildExteriorCity(
    scene,
    materials,
    colliders,
    inspectables,
    animatedFans,
    animatedGates,
    {
      anisotropy: renderer.capabilities.getMaxAnisotropy(),
      isSoftwareGl,
    }
  );
  const {
    roofGroup,
    roofTopProps,
    zoneGroups,
    nocWallManager,
    updateLeds,
  } = buildDataCenter(scene, materials, colliders, inspectables, doors);

  // Freeze transform matrices on static world meshes while keeping doors, gates, fans & ancestors dynamic
  scene.updateMatrixWorld(true);
  const dynamicExact = new Set([camera, scene, sunLight, hemiLight, fillLight]);
  const addDyn = (obj) => {
    if (!obj) return;
    obj.traverse?.((child) => {
      dynamicExact.add(child);
    });
    dynamicExact.add(obj);
  };
  doors.forEach((d) => {
    addDyn(d.leafA);
    addDyn(d.leafB);
    d.dynamicNodes?.forEach(addDyn);
  });
  animatedGates.forEach((g) => {
    addDyn(g.target);
    addDyn(g.leafA);
    addDyn(g.leafB);
    addDyn(g.leafL);
    addDyn(g.leafR);
    addDyn(g.armPivot);
    g.dynamicNodes?.forEach(addDyn);
  });
  animatedFans.forEach(addDyn);

  const dynamicAncestors = new Set();
  dynamicExact.forEach((node) => {
    let cur = node;
    while (cur) {
      dynamicAncestors.add(cur);
      cur = cur.parent;
    }
  });
  scene.traverse((obj) => {
    if (!dynamicExact.has(obj)) {
      obj.matrixAutoUpdate = false;
      if (!dynamicAncestors.has(obj)) {
        obj.matrixWorldAutoUpdate = false;
      }
    }
  });

  if (!isSoftwareGl) {
    renderer.compile(scene, camera);
    // Pre-upload all room CanvasTextures/DataTextures to GPU before visibility culling hides rooms
    const warmedTex = new Set();
    scene.traverse((obj) => {
      const mat = obj.material;
      if (!mat) return;
      const mats = Array.isArray(mat) ? mat : [mat];
      for (let i = 0; i < mats.length; i++) {
        const m = mats[i];
        if (!m) continue;
        const keys = Object.keys(m);
        for (let k = 0; k < keys.length; k++) {
          const v = m[keys[k]];
          if (v && (v.isCanvasTexture || v.isDataTexture) && !warmedTex.has(v)) {
            warmedTex.add(v);
            renderer.initTexture(v);
          }
        }
      }
    });
  }

  // DOM HUD References
  const heroPortalEl = document.getElementById('hero-portal');
  const portalMaskGroupEl = document.getElementById('portal-mask-group');
  const portalBottomMeasureEl = document.getElementById('portal-bottom-measure');
  const portalCopyEl = document.getElementById('portal-copy');
  const portalQuickActionsEl = document.getElementById('portal-quick-actions');
  const btnHeroStart = document.getElementById('btn-hero-start');
  const finalePortalEl = document.getElementById('finale-portal');
  const finaleMaskGroupEl = document.getElementById('finale-mask-group');
  const finaleBottomMeasureEl = document.getElementById('finale-bottom-measure');
  const finaleCopyEl = document.getElementById('finale-copy');
  const finaleActionsEl = document.getElementById('finale-actions');
  const btnFinaleOrbit = document.getElementById('btn-finale-orbit');
  const btnFinaleWalk = document.getElementById('btn-finale-walk');
  const btnFinaleRestart = document.getElementById('btn-finale-restart');
  const storyOverlayEl = document.getElementById('story-overlay');
  const storyBadgeEl = document.getElementById('story-badge');
  const storyCounterEl = document.getElementById('story-counter');
  const storyProgressFillEl = document.getElementById('story-progress-fill');
  const storyTitleEl = document.getElementById('story-title');
  const storyBodyEl = document.getElementById('story-body');
  const storyActionsEl = document.getElementById('story-actions');
  const zoneLabelEl = document.getElementById('current-zone-label');
  const modeReadoutEl = document.getElementById('mode-readout');
  const walkReticleEl = document.getElementById('walk-reticle');
  const walkHintEl = document.getElementById('walk-hint');
  const touchDpadEl = document.getElementById('touch-dpad');
  const inspectorBarEl = document.getElementById('inspector-bar');
  const inspectorCatEl = document.getElementById('inspector-category');
  const inspectorNameEl = document.getElementById('inspector-name');
  const inspectorSpecsEl = document.getElementById('inspector-specs');
  const btnCloseInspector = document.getElementById('btn-close-inspector');

  const btnModeTour = document.getElementById('btn-mode-tour');
  const btnModeOrbit = document.getElementById('btn-mode-orbit');
  const btnModeWalk = document.getElementById('btn-mode-walk');
  const tourCardEl = document.getElementById('tour-card');
  const tourStageBadgeEl = document.getElementById('tour-stage-badge');
  const tourStepBadgeEl = document.getElementById('tour-step-badge');
  const tourTitleEl = document.getElementById('tour-title');
  const tourDescEl = document.getElementById('tour-desc');
  const tourRangeEl = document.getElementById('tour-range');
  const btnTourPrev = document.getElementById('btn-tour-prev');
  const btnTourNext = document.getElementById('btn-tour-next');
  const presetBtns = Array.from(document.querySelectorAll('.preset-btn'));
  const btnToggleRoof = document.getElementById('btn-toggle-roof');
  const btnToggleBlueprint = document.getElementById('btn-toggle-blueprint');
  const btnCollapseDock = document.getElementById('btn-collapse-dock');
  const dockWrapper = document.getElementById('dock-wrapper');
  const btnToggleKroki = document.getElementById('btn-toggle-kroki');
  const krokiBody = document.getElementById('kroki-body');
  const krokiCanvas = document.getElementById('kroki-canvas');
  const audioToggleBtns = Array.from(document.querySelectorAll('[data-audio-toggle]'));
  const exploreToggleBtns = Array.from(document.querySelectorAll('[data-explore-toggle]'));

  const audio = createDataCenterAudio();

  function syncAudioToggleBtns() {
    const isMuted = audio.isMuted();
    const label = isMuted ? 'Ses Kapalı' : 'Ses Açık';
    audioToggleBtns.forEach((btn) => {
      btn.classList.toggle('muted', isMuted);
      btn.setAttribute('aria-pressed', String(!isMuted));
      const labelEl = btn.querySelector('.quick-btn-label');
      if (labelEl) labelEl.textContent = label;
      else btn.textContent = label;
    });
  }

  syncAudioToggleBtns();
  audioToggleBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      audio.unlock();
      audio.setMuted(!audio.isMuted());
      syncAudioToggleBtns();
    });
  });

  let roofRemoved = false;
  let blueprintViewActive = false;
  let devUiEnabled = false;
  let lastDevToggleMs = -1000;
  let currentMode = 'tour';
  let currentTourT = 0;
  const EXTERIOR_PRESETS = new Set(['campus', 'chiller', 'generator']);

  const STORY_BEATS = [
    {
      id: 'campus-tier3',
      min: 0.022,
      max: 0.075,
      pos: 'bottom-right',
      badge: '01 · TEMEL KAVRAMLAR',
      title: 'Veri Merkezi ve Tier III Nedir?',
      points: [
        {
          label: 'Veri Merkezi Nedir?',
          text: 'Kullandığımız tüm uygulamaların, fotoğrafların ve banka işlemlerinin 7/24 kesintisiz çalıştığı, yüksek güvenlikli dev bilgisayar binalarıdır.',
        },
        {
          label: 'Tier III Standardı Ne Sağlar?',
          text: 'Bina içindeki bir elektrik hattına ya da soğutma ünitesine bakım yapılırken bile yedek sistemlerin devreye girip hizmeti hiç durdurmamasını (%99.982 süreklilik) garanti eder.',
        },
      ],
    },
    {
      id: 'lobby-reception',
      min: 0.075,
      max: 0.104,
      pos: 'bottom-right',
      badge: '02 · KARŞILAMA & KAYIT',
      title: 'İçeri Kimler Girebilir?',
      points: [
        {
          label: 'Kimlik & Randevu Kontrolü:',
          text: 'Tesise gelen teknisyen ve ziyaretçiler önce 7/24 açık resepsiyonda kimlik doğrulaması yapar; izni olmayan hiç kimse lobi dışına çıkamaz.',
        },
        {
          label: 'Süreli ve Bölgeye Özel Kart:',
          text: 'Her kişiye yalnızca görevli olduğu odayı ve belirlenen saat aralığını açabilen akıllı geçiş kartı tanımlanır.',
        },
      ],
    },
    {
      id: 'lobby-noc-gate',
      min: 0.104,
      max: 0.125,
      pos: 'bottom-right',
      badge: '03 · İZLEME BÖLGESİ',
      title: 'Kontrol Merkezi (NOC) Girişi',
      points: [
        {
          label: '7/24 Canlı Gözetim Ekibi:',
          text: 'Bu turnike, binanın elektriğini, soğutmasını, ağ trafiğini ve güvenlik kameralarını gece gündüz izleyen Kontrol Merkezi’ne açılır.',
        },
        {
          label: 'Sadece Yetkili Operatörler:',
          text: 'Sunucu bakımı yapan personel dahi bu bölüme geçemez; her birimin giriş yetkisi birbirinden tamamen ayrılmıştır.',
        },
      ],
    },
    {
      id: 'lobby-mantrap-gate',
      min: 0.125,
      max: 0.162,
      pos: 'bottom-right',
      badge: '04 · ÇİFT KAPILI GEÇİŞ',
      title: 'Güvenlik Bölmesi (Mantrap)',
      points: [
        {
          label: 'Aynı Anda Tek Kişi:',
          text: 'Sunucu tarafına giden ana kapı tek parça değil, iki kapılı bir güvenlik bölmesidir. İlk kapı tamamen kapanıp kilitlenmeden ikinci kapı açılmaz.',
        },
        {
          label: 'İzinsiz Takibi Önler:',
          text: 'Kart okutan bir kişinin arkasından başka birinin gizlice içeri sızmasını (tailgating) fiziksel olarak imkânsız hâle getirir.',
        },
      ],
    },
    {
      id: 'security-xray-desk',
      min: 0.162,
      max: 0.183,
      pos: 'bottom-right',
      badge: '05 · FİZİKSEL GÜVENLİK',
      title: 'X-Ray Tarama & Güvenlik Kontrolü',
      points: [
        {
          label: 'Çanta ve Parça Taraması:',
          text: 'İçeri sokulacak tüm teknisyen çantaları, el aletleri ve yedek parçalar havalimanlarındaki gibi X-Ray cihazından geçirilerek tek tek kontrol edilir.',
        },
        {
          label: 'Sürekli Güvenlik Denetimi:',
          text: 'Görevli masasında giriş izinleri ile koruyucu ekipman kuralları denetlenir; acil durumlara karşı yangın söndürücü hazır tutulur.',
        },
      ],
    },
    {
      id: 'security-dual-capsules',
      min: 0.183,
      max: 0.203,
      pos: 'bottom-right',
      badge: '06 · BİYOMETRİK KAPSÜL',
      title: 'Tartımlı Biyometrik Güvenlik Kapsülü',
      points: [
        {
          label: 'Parmak İzi + Kilitli Cam:',
          text: 'Kapsülün içine tek seferde yalnızca bir kişi girer; biyometrik doğrulama tamamlanıp dış cam kapanmadan sunucu salonu kapısı açılmaz.',
        },
        {
          label: 'Akıllı Ağırlık Kontrolü:',
          text: 'Zemindeki hassas terazi kişinin giriş ve çıkıştaki kilosunu karşılaştırır; içeriden izinsiz bir disk ya da cihaz çıkarılırsa ağırlık farkını yakalayıp çıkışı kilitler.',
        },
      ],
    },
    {
      id: 'staging-nvr-logistics',
      min: 0.203,
      max: 0.232,
      pos: 'bottom-right',
      badge: '07 · DONANIM HAZIRLIK',
      title: 'Kamera Kayıt Sistemi & Donanım Lojistiği',
      points: [
        {
          label: 'SEC-NVR-01 Güvenlik Kaydı:',
          text: 'Tesis genelindeki kameralar, kartlı geçişler ve X-Ray görüntüleri bu özel kabinde yedekli olarak kaydedilir.',
        },
        {
          label: 'Taşıma Arabası & Yedek Parçalar:',
          text: 'Ağır sunucular statik elektrik korumalı kaldırma arabasıyla taşınır; yedek güç kaynakları ve fiber kablolar hemen yandaki raflarda hazır bekletilir.',
        },
      ],
    },
    {
      id: 'staging-bench-test',
      min: 0.232,
      max: 0.261,
      pos: 'bottom-right',
      badge: '08 · TEST & ÖN KURULUM',
      title: 'Canlı Sisteme Almadan Önce Test',
      points: [
        {
          label: 'Statik Korumalı Test Masası:',
          text: 'Yeni gelen sunucuların yazılım güncellemeleri ve donanım kontrolleri, hassas parçalara zarar vermeyen topraklı test tezgahında yapılır.',
        },
        {
          label: 'TST-01 Deneme Kabini:',
          text: 'Her cihaz canlı ağa bağlanmadan önce bu deneme kabininde güç, sıcaklık ve performans testinden geçirilir; sorunsuz olanlar sunucu salonuna alınır.',
        },
      ],
    },
    {
      id: 'power-batteries',
      min: 0.261,
      max: 0.32,
      pos: 'bottom-right',
      badge: '09 · GÜÇ ODASI · AKÜLER',
      title: 'Kesintisiz Dev Lityum Akü Odaları',
      points: [
        {
          label: 'Elektrik Kesilince İlk Köprü:',
          text: 'Şehir elektriği kesildiği anda dev akü grupları saniyenin binde biri bile kaybetmeden tüm binayı besler; dizel jeneratörler çalışana kadar yaklaşık 15 dakika tam yükü taşır.',
        },
        {
          label: 'İki Bağımsız Akü Koridoru (BAT-A / B):',
          text: 'Aküler iki ayrı koridor hâlinde çalışır. Bir koridorda bakım yapılırken diğer koridor sistemi tek başına korumaya devam eder.',
        },
      ],
    },
    {
      id: 'power-ups-n1',
      min: 0.32,
      max: 0.344,
      pos: 'bottom-right',
      badge: '10 · GÜÇ ODASI · UPS',
      title: 'Kesintisiz Güç Kaynakları (3×500 kVA UPS)',
      points: [
        {
          label: 'Temiz ve Sabit Elektrik:',
          text: 'Şebekedeki ani voltaj düşüşlerini veya dalgalanmaları süzerek hassas sunuculara her an tertemiz ve kararlı enerji ulaştırır.',
        },
        {
          label: 'Biri Dursa da Diğerleri Yeter (N+1):',
          text: 'Üç adet 500 kVA UPS birbirini yedekler. Bir ünite arızalansa veya bakıma alınsa bile kalan ikisi tüm sunucu salonunu rahatlıkla çalıştırır.',
        },
      ],
    },
    {
      id: 'power-ats-busbar',
      min: 0.344,
      max: 0.392,
      pos: 'bottom-right',
      badge: '11 · GÜÇ ODASI · ÇİFT HAT',
      title: 'Otomatik Transfer & Çift Enerji Hattı',
      points: [
        {
          label: 'Otomatik Jeneratör Geçişi (ATS):',
          text: 'Uzun süreli kesintilerde akıllı transfer panosu yükü otomatik olarak dışarıdaki dev dizel jeneratörlere aktarır ve kesintisiz devamlılık sağlar.',
        },
        {
          label: 'Sunuculara İki Ayrı Yol (Feed-A & B):',
          text: 'Tavandan giden kalın bakır baralar ve ikinci yedek hat sunuculara iki ayrı rota üzerinden ulaşır; bir hat tamamen kapatılsa bile hiçbir sunucu kapanmaz.',
        },
      ],
    },
    {
      id: 'server-edge-core',
      min: 0.392,
      max: 0.464,
      pos: 'bottom-right',
      badge: '12 · SUNUCU SALONU · AĞ & GÜVENLİK',
      title: 'İnternet Girişi & Siber Saldırı Kalkanı',
      points: [
        {
          label: 'Çift İnternet & DDoS Kalkanı:',
          text: 'Dış dünyadan gelen tüm internet trafiği iki farklı operatör hattından karşılanır; dev güvenlik duvarı zararlı saldırı trafiğini sunuculara ulaşmadan temizler.',
        },
        {
          label: '400G Ana Ağ Omurgası:',
          text: 'Temizlenen veriler tavan köprülerinden geçen çok yüksek hızlı fiber hatlarla salondaki tüm sunucu sıralarına saniyeler içinde dağıtılır.',
        },
      ],
    },
    {
      id: 'server-mmr-fire',
      min: 0.464,
      max: 0.502,
      pos: 'bottom-right',
      badge: '13 · SUNUCU SALONU · FİBER & YANGIN',
      title: 'Çift Fiber Girişi & Gazlı Söndürme',
      points: [
        {
          label: 'Ayrı Güzergâhlı Fiber Hatlar:',
          text: 'Binanın dışından iki farklı yeraltı tünelinden gelen sarı ve turkuaz fiber kablolar bu odada toplanır; dışarıda bir kazıda tek hat kopsa bile internet kesilmez.',
        },
        {
          label: 'Susuz Gazlı Yangın Söndürme:',
          text: 'Yangın algılandığında su yerine elektrik iletmeyen özel temiz gaz (Novec 1230) püskürtülür; bilgisayarlara zarar vermeden alevi anında söndürür.',
        },
      ],
    },
    {
      id: 'server-cold-aisle',
      min: 0.502,
      max: 0.532,
      pos: 'bottom-right',
      badge: '14 · SUNUCU SALONU · SOĞUK KORİDOR',
      title: '42U Kabinetler & Kapalı Soğuk Koridor',
      points: [
        {
          label: 'Neden Koridorun Üstü Camla Kapalı?',
          text: 'Karşılıklı dizilen sunucu kabinetlerinin arası cam tavan ve otomatik kapıyla kapatılır. Böylece soğuk hava dışarı kaçmaz ve yalnızca sunucuların ön yüzünü soğutur.',
        },
        {
          label: 'Her Kabine Çift Güç & Çift Ağ:',
          text: 'Her kabinetin tepesinden hem iki ayrı elektrik hattı hem iki ayrı fiber ağ kablosu girer; tek bir kablo arızalansa dahi hizmet aksamaz.',
        },
      ],
    },
    {
      id: 'server-crah-airflow',
      min: 0.532,
      max: 0.556,
      pos: 'bottom-right',
      badge: '15 · SUNUCU SALONU · HAVA DÖNGÜSÜ',
      title: 'Yükseltilmiş Taban & Hassas Klimalar',
      points: [
        {
          label: 'Alttan Üflemeli Soğuk Hava:',
          text: 'Duvarlardaki büyük hassas klimalar soğutulmuş havayı yükseltilmiş döşemenin altına basar; bu hava delikli yer karolarından doğrudan sunucu önlerine yükselir.',
        },
        {
          label: 'Sıcak Havanın Geri Dönüşü:',
          text: 'Sunucuların arkasından çıkan sıcak hava tavan boşluğundan klimalara geri döner. Sıcak ve soğuk hava birbirine karışmadığı için enerji tasarrufu sağlanır.',
        },
      ],
    },
    {
      id: 'mech-phe-pumps-buffer',
      min: 0.556,
      max: 0.59,
      pos: 'bottom-right',
      badge: '16 · SOĞUTMA ODASI · POMPA & TANK',
      title: 'Isı Eşanjörü, Pompalar & Soğuk Su Tankı',
      points: [
        {
          label: 'Dışarıdan İçeriye Güvenli Soğutma:',
          text: 'Dışarıdaki dev soğutma ünitelerinden gelen su, plakalı ısı eşanjörü sayesinde içerideki temiz devreye soğukluğunu aktarır ve yedekli pompalarla klimalara taşınır.',
        },
        {
          label: '3000 Litrelik Tampon Tank:',
          text: 'Elektrik kesilip jeneratör devreye girene kadar yaklaşık 12 dakika boyunca içerideki soğuk suyu döndürmeye devam eden yedek soğutma deposudur.',
        },
      ],
    },
    {
      id: 'mech-novec-central',
      min: 0.59,
      max: 0.614,
      pos: 'bottom-right',
      badge: '17 · SOĞUTMA ODASI · MERKEZİ SÖNDÜRME',
      title: 'Merkezi Temiz Gazlı Söndürme Deposu',
      points: [
        {
          label: '6 Adet Yüksek Basınçlı Gaz Tüpü:',
          text: 'Bütün kritik odaları koruyan temiz gaz tüpleri bu merkezde yer alır. İçerideki cihazlara hiç zarar vermeden oksijeni değil, yanma ısısını keserek yangını durdurur.',
        },
        {
          label: 'Sadece İlgili Odaya Otomatik Müdahale:',
          text: 'Hangi odada duman ya da aşırı ısı algılanırsa seçici vanalar gazı yalnızca o odaya yönlendirir; diğer odalar etkilenmeden çalışmayı sürdürür.',
        },
      ],
    },
    {
      id: 'mech-vfd-scada',
      min: 0.614,
      max: 0.652,
      pos: 'bottom-right',
      badge: '18 · SOĞUTMA ODASI · AKILLI KONTROL',
      title: 'Akıllı Pompa Hızı & Soğutma Ekranı',
      points: [
        {
          label: 'İhtiyaca Göre Çalışan Pompalar:',
          text: 'Sunucu yükü azaldığında akıllı sürücü panosu pompa hızını otomatik düşürerek gereksiz elektrik tüketimini önler; soğutma suyunun donmasını engelleyen glikol karışımı dengelenir.',
        },
        {
          label: '7/24 Sıcaklık & Basınç İzleme:',
          text: 'Duvardaki canlı izleme ekranı giden ve dönen su sıcaklıklarını, pompa debilerini ve tüm hat basınçlarını kesintisiz olarak takip eder.',
        },
      ],
    },
    {
      id: 'noc-videowall-ops',
      min: 0.676,
      max: 0.728,
      pos: 'bottom-right',
      badge: '19 · KONTROL MERKEZİ (NOC)',
      title: '7/24 Dev İzleme Duvarı & Operatörler',
      points: [
        {
          label: 'Tesisin Kalbi Tek Ekranda:',
          text: '4 panelli dev ekranda binanın toplam güç tüketimi (1.42 MW), enerji verimliliği (PUE 1.23), sıcaklık değerleri ve tüm güvenlik kameraları anlık izlenir.',
        },
        {
          label: 'Vardiyalı Uzman Ekip (OP-01..04):',
          text: 'Çoklu monitörlü masalarda çalışan operatörler ağ trafiğini ve elektrik/soğutma alarmlarını gece gündüz takip edip anında müdahale eder.',
        },
      ],
    },
    {
      id: 'noc-idf-printer',
      min: 0.728,
      max: 0.764,
      pos: 'bottom-right',
      badge: '20 · KONTROL MERKEZİ · ARŞİV & AĞ',
      title: 'Sistem Plan Arşivi & Yerel Ağ Kabini',
      points: [
        {
          label: 'Acil Durum Planları & Çelik Arşiv:',
          text: 'Elektrik kesintisi veya ağ arızası anında hızlı başvuru yapılabilmesi için güncel bina krokileri ve vardiya raporları büyük boy yazıcıdan basılıp kilitli arşivde tutulur.',
        },
        {
          label: 'NOC-IDF-01 Bağlantı Kabini:',
          text: 'Kontrol odasındaki tüm operatör bilgisayarları ve dev izleme duvarı bu kabin üzerinden ana sunucu salonuyla doğrudan ve güvenli biçimde haberleşir.',
        },
      ],
    },
    {
      id: 'noc-window-exit',
      min: 0.764,
      max: 0.812,
      pos: 'bottom-right',
      badge: '21 · KONTROL MERKEZİ · GÖZLEM & ÇIKIŞ',
      title: 'Panoramik Gözlem Camı & Çıkış',
      points: [
        {
          label: 'Ses Yalıtımlı Tam Görüş:',
          text: 'Yangın dayanımlı geniş cam duvar sayesinde operatörler yüksek fan gürültüsünden etkilenmeden ana sunucu salonunu doğrudan gözlemleyebilir.',
        },
        {
          label: 'Güvenli Çıkış Hattı:',
          text: 'Test ve ölçüm cihazlarının tutulduğu kilitli dolabın ardından kartlı çıkış turnikeleriyle lobiye, oradan da kampüs dışına çıkılır.',
        },
      ],
    },
    {
      id: 'exterior-chiller-isp',
      min: 0.892,
      max: 0.938,
      pos: 'bottom-right',
      badge: '22 · DIŞ SAHA · SOĞUTMA & FİBER',
      title: 'Dış Soğutma Üniteleri & Fiber Menholleri',
      points: [
        {
          label: 'Doğal Dış Havayla Tasarruf (Chiller):',
          text: 'Dışarıdaki 3 adet 850 kW soğutma ünitesi hava serinlediğinde kompresörleri kapatıp dış havayı kullanır; böylece elektrik tüketimini ciddi oranda azaltır.',
        },
        {
          label: 'İki Farklı Yeraltı Fiber Girişi:',
          text: 'Tesise birbirinden tamamen uzak iki ayrı noktadan yeraltı internet kabloları girer; dışarıda bir kazı çalışması olsa bile bağlantı kopmaz.',
        },
      ],
    },
    {
      id: 'exterior-trafo-gen',
      min: 0.938,
      max: 0.974,
      pos: 'bottom-right',
      badge: '23 · DIŞ SAHA · ENERJİ & JENERATÖR',
      title: 'Yüksek Gerilim Trafosu & Dev Jeneratörler',
      points: [
        {
          label: 'Çift Hat 34.5 kV Enerji Beslemesi:',
          text: 'Şehir şebekesinden gelen yüksek gerilim hattı iki adet dev trafoda düşürülerek binaya çift hat hâlinde güvenli biçimde ulaştırılır.',
        },
        {
          label: '72 Saat Yakıtlı Dizel Jeneratörler:',
          text: 'Elektrik günlerce kesilse bile 2 adet 2.5 MVA dizel jeneratör otomatik devreye girer; yakıt ikmali yapılmadan tesisi 3 gün boyunca kesintisiz çalıştırabilir.',
        },
      ],
    },
  ];
  const TOTAL_STORY_STEPS = STORY_BEATS.length + 1;
  let shownStoryId = '';
  let pendingStory = null;
  let storyExitTimer = null;

  function renderStoryBeat(beat, beatIdx) {
    shownStoryId = beat.id;
    storyOverlayEl.classList.remove('story-visible', 'story-leaving');
    storyOverlayEl.dataset.pos = beat.pos || 'bottom-right';
    storyBadgeEl.textContent = beat.badge;
    if (storyCounterEl) {
      storyCounterEl.textContent = `${String(beatIdx + 1).padStart(2, '0')} / ${String(TOTAL_STORY_STEPS).padStart(2, '0')}`;
    }
    if (storyProgressFillEl) {
      const pct = Math.round(((beatIdx + 1) / TOTAL_STORY_STEPS) * 100);
      storyProgressFillEl.style.width = `${pct}%`;
    }
    storyTitleEl.textContent = beat.title;
    storyBodyEl.textContent = '';
    beat.points.forEach((pt) => {
      const p = document.createElement('p');
      p.className = 'story-point';
      const strong = document.createElement('strong');
      strong.textContent = `${pt.label} `;
      p.appendChild(strong);
      p.appendChild(document.createTextNode(pt.text));
      storyBodyEl.appendChild(p);
    });

    const hasActions = Array.isArray(beat.actions) && beat.actions.length > 0;
    storyOverlayEl.classList.toggle('has-actions', hasActions);
    if (storyActionsEl) {
      storyActionsEl.textContent = '';
      if (hasActions) {
        beat.actions.forEach((act) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = act.primary ? 'story-action-btn primary' : 'story-action-btn';
          btn.textContent = act.label;
          btn.addEventListener('click', () => {
            setDevUi(true);
            nav.setMode(act.mode || 'orbit');
          });
          storyActionsEl.appendChild(btn);
        });
        storyActionsEl.hidden = false;
      } else {
        storyActionsEl.hidden = true;
      }
    }

    storyOverlayEl.hidden = false;
    void storyOverlayEl.offsetWidth;
    requestAnimationFrame(() => {
      if (shownStoryId === beat.id && !storyOverlayEl.classList.contains('story-leaving')) {
        storyOverlayEl.classList.add('story-visible');
      }
    });
  }

  let portalOriginDirty = true;
  let portalMaxScale = 220;

  function syncPortalZoomOrigin() {
    if (!portalOriginDirty || !heroPortalEl || heroPortalEl.hidden || !portalMaskGroupEl) return;
    const prevMaskTf = portalMaskGroupEl.style.transform;
    const prevCopyTf = portalCopyEl ? portalCopyEl.style.transform : '';
    portalMaskGroupEl.style.transform = 'none';
    if (portalCopyEl) portalCopyEl.style.transform = 'translateX(-50%)';

    let cx = window.innerWidth * 0.535;
    let cy = window.innerHeight * 0.49;
    let glyphW = 30;
    let glyphH = 36;
    try {
      if (portalBottomMeasureEl) {
        const txt = portalBottomMeasureEl.textContent || '';
        const cIdx = txt.indexOf('Ç');
        const aIdx = txt.indexOf('A', Math.max(0, cIdx));
        if (aIdx >= 0) {
          const ext = portalBottomMeasureEl.getExtentOfChar(aIdx);
          if (ext && ext.width > 0 && ext.height > 0) {
            // Target the wide solid crossbar of 'A' in 'ÇALIŞIR?'
            glyphW = ext.width;
            glyphH = ext.height;
            cx = ext.x + ext.width * 0.5;
            cy = ext.y + ext.height * 0.645;
          }
        }
      }
    } catch {
      // Fallback to estimated coordinates if SVG glyph box is unavailable
    }

    const maxDx = Math.max(cx, window.innerWidth - cx);
    const maxDy = Math.max(cy, window.innerHeight - cy);
    const needX = maxDx / Math.max(1.5, glyphW * 0.13);
    const needY = maxDy / Math.max(1.2, glyphH * 0.042);
    portalMaxScale = Math.max(180, Math.ceil(Math.max(needX, needY) * 1.45));

    portalMaskGroupEl.style.transformOrigin = `${cx.toFixed(1)}px ${cy.toFixed(1)}px`;
    if (portalCopyEl) {
      const copyRect = portalCopyEl.getBoundingClientRect();
      if (copyRect.width > 0) {
        portalCopyEl.style.transformOrigin = `${(cx - copyRect.left).toFixed(1)}px ${(cy - copyRect.top).toFixed(1)}px`;
      }
    }

    portalMaskGroupEl.style.transform = prevMaskTf;
    if (portalCopyEl) portalCopyEl.style.transform = prevCopyTf;
    portalOriginDirty = false;
  }

  let finaleOriginDirty = true;
  let finaleMaxScale = 220;

  function syncFinaleZoomOrigin() {
    if (!finaleOriginDirty || !finalePortalEl || finalePortalEl.hidden || !finaleMaskGroupEl) return;
    const prevMaskTf = finaleMaskGroupEl.style.transform;
    const prevCopyTf = finaleCopyEl ? finaleCopyEl.style.transform : '';
    finaleMaskGroupEl.style.transform = 'none';
    if (finaleCopyEl) finaleCopyEl.style.transform = 'translateX(-50%)';

    let cx = window.innerWidth * 0.535;
    let cy = window.innerHeight * 0.49;
    let glyphW = 30;
    let glyphH = 36;
    try {
      if (finaleBottomMeasureEl) {
        const txt = finaleBottomMeasureEl.textContent || '';
        const cIdx = txt.indexOf('Ç');
        const aIdx = txt.indexOf('A', Math.max(0, cIdx));
        if (aIdx >= 0) {
          const ext = finaleBottomMeasureEl.getExtentOfChar(aIdx);
          if (ext && ext.width > 0 && ext.height > 0) {
            // Target the wide solid crossbar of 'A' in 'BÖYLE ÇALIŞIR.'
            glyphW = ext.width;
            glyphH = ext.height;
            cx = ext.x + ext.width * 0.5;
            cy = ext.y + ext.height * 0.645;
          }
        }
      }
    } catch {
      // Fallback to estimated coordinates if SVG glyph box is unavailable
    }

    const maxDx = Math.max(cx, window.innerWidth - cx);
    const maxDy = Math.max(cy, window.innerHeight - cy);
    const needX = maxDx / Math.max(1.5, glyphW * 0.13);
    const needY = maxDy / Math.max(1.2, glyphH * 0.042);
    finaleMaxScale = Math.max(180, Math.ceil(Math.max(needX, needY) * 1.45));

    finaleMaskGroupEl.style.transformOrigin = `${cx.toFixed(1)}px ${cy.toFixed(1)}px`;
    if (finaleCopyEl) {
      const copyRect = finaleCopyEl.getBoundingClientRect();
      if (copyRect.width > 0) {
        finaleCopyEl.style.transformOrigin = `${(cx - copyRect.left).toFixed(1)}px ${(cy - copyRect.top).toFixed(1)}px`;
      }
    }

    finaleMaskGroupEl.style.transform = prevMaskTf;
    if (finaleCopyEl) finaleCopyEl.style.transform = prevCopyTf;
    finaleOriginDirty = false;
  }

  document.fonts?.ready?.then(() => {
    portalOriginDirty = true;
    finaleOriginDirty = true;
    syncPortalZoomOrigin();
    syncFinaleZoomOrigin();
  });

  function updateHeroIntroState() {
    if (heroPortalEl) {
      const showPortal = !devUiEnabled && currentMode === 'tour' && currentTourT < 0.022;
      if (showPortal) {
        heroPortalEl.hidden = false;
        syncPortalZoomOrigin();

        const p = THREE.MathUtils.clamp(currentTourT / 0.022, 0, 1);
        const scale = 1 + Math.pow(p, 2.0) * portalMaxScale;
        const copyAlpha = 1 - THREE.MathUtils.smoothstep(p, 0.04, 0.30);

        heroPortalEl.style.opacity = '1';
        if (portalMaskGroupEl) {
          portalMaskGroupEl.style.transform = `scale(${scale.toFixed(3)})`;
        }
        if (portalCopyEl) {
          portalCopyEl.style.opacity = copyAlpha.toFixed(3);
          portalCopyEl.style.transform = `translateX(-50%) scale(${scale.toFixed(3)})`;
        }
        if (btnHeroStart) {
          btnHeroStart.style.pointerEvents = copyAlpha > 0.15 ? 'auto' : 'none';
        }
        if (portalQuickActionsEl) {
          portalQuickActionsEl.style.pointerEvents = copyAlpha > 0.15 ? 'auto' : 'none';
        }
      } else {
        heroPortalEl.hidden = true;
      }
    }

    if (finalePortalEl) {
      const showFinale = !devUiEnabled && currentMode === 'tour' && currentTourT > 0.976;
      if (showFinale) {
        finalePortalEl.hidden = false;
        syncFinaleZoomOrigin();

        const q = THREE.MathUtils.clamp((currentTourT - 0.976) / (1 - 0.976), 0, 1);
        const inv = 1 - q;
        const scale = 1 + Math.pow(inv, 2.0) * finaleMaxScale;
        const copyAlpha = THREE.MathUtils.smoothstep(q, 0.66, 0.98);

        finalePortalEl.style.opacity = '1';
        if (finaleMaskGroupEl) {
          finaleMaskGroupEl.style.transform = `scale(${scale.toFixed(3)})`;
        }
        if (finaleCopyEl) {
          finaleCopyEl.style.opacity = copyAlpha.toFixed(3);
          finaleCopyEl.style.transform = `translateX(-50%) scale(${scale.toFixed(3)})`;
        }
        if (finaleActionsEl) {
          finaleActionsEl.style.pointerEvents = copyAlpha > 0.25 ? 'auto' : 'none';
        }
      } else {
        finalePortalEl.hidden = true;
      }
    }

    if (!storyOverlayEl) return;
    const showStory = !devUiEnabled && currentMode === 'tour';
    const beatIdx = showStory
      ? STORY_BEATS.findIndex((b) => currentTourT >= b.min && currentTourT < b.max)
      : -1;
    const beat = beatIdx >= 0 ? STORY_BEATS[beatIdx] : null;
    const desiredId = beat ? beat.id : '';

    // Immediate hide when switching to Developer/Explore UI or leaving Tour mode
    if (!showStory) {
      if (storyExitTimer) {
        clearTimeout(storyExitTimer);
        storyExitTimer = null;
      }
      pendingStory = null;
      shownStoryId = '';
      storyOverlayEl.classList.remove('story-visible', 'story-leaving', 'has-actions');
      storyOverlayEl.hidden = true;
      return;
    }

    if (desiredId === shownStoryId) {
      pendingStory = beat ? { beat, beatIdx } : null;
      if (storyExitTimer && beat) {
        clearTimeout(storyExitTimer);
        storyExitTimer = null;
        storyOverlayEl.classList.remove('story-leaving');
        storyOverlayEl.classList.add('story-visible');
      }
      return;
    }

    // Nothing currently visible -> enter immediately with staggered reveal
    if (storyOverlayEl.hidden || shownStoryId === '') {
      if (storyExitTimer) {
        clearTimeout(storyExitTimer);
        storyExitTimer = null;
      }
      pendingStory = null;
      if (beat) {
        renderStoryBeat(beat, beatIdx);
      }
      return;
    }

    // Current beat is visible -> animate out smoothly first, then reveal next beat (or hide)
    pendingStory = beat ? { beat, beatIdx } : null;
    if (!storyExitTimer) {
      storyOverlayEl.classList.remove('story-visible', 'has-actions');
      storyOverlayEl.classList.add('story-leaving');
      storyExitTimer = setTimeout(() => {
        storyExitTimer = null;
        storyOverlayEl.classList.remove('story-leaving');
        if (pendingStory) {
          const next = pendingStory;
          pendingStory = null;
          renderStoryBeat(next.beat, next.beatIdx);
        } else {
          shownStoryId = '';
          storyOverlayEl.hidden = true;
        }
      }, 255);
    }
  }

  function setRoofRemoved(removed) {
    if (roofRemoved === removed) return;
    roofRemoved = removed;
    roofGroup.visible = !roofRemoved;
    btnToggleRoof.setAttribute('aria-pressed', String(roofRemoved));
    renderer.shadowMap.needsUpdate = true;
  }

  function showInspector(info) {
    inspectorCatEl.textContent = info.category;
    inspectorNameEl.textContent = info.name;
    inspectorSpecsEl.textContent = info.specs;
    inspectorBarEl.hidden = false;
    audio.playInspectCue();
  }

  btnCloseInspector.addEventListener('click', () => {
    inspectorBarEl.hidden = true;
  });

  const TOUR_CHAPTERS = [
    {
      min: 0.0,
      max: 0.02,
      stage: 'BÖLÜM 1 · DIŞ KAMPÜS → GİRİŞ LOBİSİ',
      step: '1 / 11',
      title: 'Tier-III Veri Merkezi Kampüsü',
      desc: 'Çift hatlı 34.5 kV enerji beslemesi, çevre güvenlik çiti, nizamiye ve ana veri merkezi binasına dış bakış.',
    },
    {
      min: 0.02,
      max: 0.07,
      stage: 'BÖLÜM 1 · KAMPÜS GÜVENLİĞİ',
      step: '2 / 11',
      title: 'Nizamiye & Yaya Protokol Kapısı',
      desc: '7/24 kampüs çevre güvenliği ve RFID kontrollü çift kanatlı cam protokol kapısının yaklaşım sensörüyle otomatik açılışı.',
    },
    {
      min: 0.07,
      max: 0.16,
      stage: 'BÖLÜM 1 · GİRİŞ LOBİSİ',
      step: '3 / 11',
      title: 'Ana Giriş, Resepsiyon & Optik Turnikeler',
      desc: 'Otomatik cam giriş kapısından lobiye geçiş, 7/24 kayıt bankosu, ziyaretçi alanı ve Biyometrik Mantrap öncesi turnikeler.',
    },
    {
      min: 0.16,
      max: 0.261,
      stage: 'BÖLÜM 2 · GÜVENLİK & STAGİNG',
      step: '4 / 11',
      title: 'Mantrap, X-Ray, Tartımlı Kapsül & Staging',
      desc: 'Biyometrik mantrap, 140 kV X-Ray tarama, ikili tartımlı güvenlik kapsülleri ve Donanım Hazırlık (SEC-NVR-01, ESD tezgah, TST-01).',
    },
    {
      min: 0.261,
      max: 0.398,
      stage: 'BÖLÜM 3 · GÜÇ & UPS ODASI',
      step: '5 / 11',
      title: 'BAT-A/B Aküler, N+1 UPS & Ana Dağıtım',
      desc: 'Lityum-İyon akü grupları, UPS-01..03 (500 kVA N+1) üniteleri, AG/OG dağıtım panoları ve tavan bakır busbar omurgası.',
    },
    {
      min: 0.398,
      max: 0.488,
      stage: 'BÖLÜM 4A · EDGE & CORE AĞ KÜMESİ',
      step: '6 / 11',
      title: 'BGP-EDGE-01 · FW-DDOS-01 · CORE-SPINE-01',
      desc: 'Çift ISP yönlendirme (BGP4), 1.2 Tbps DDoS & Firewall koruması ve 400G Core Spine omurga kabinlerinin önünden sırayla geçiş.',
    },
    {
      min: 0.488,
      max: 0.555,
      stage: 'BÖLÜM 4B · SUNUCU SALONU',
      step: '7 / 11',
      title: 'MMR-ODF-01, Novec 1230 & Soğuk Koridor A',
      desc: 'Meet-Me fiber girişi, gazlı yangın söndürme tüpleri ve cam kapısı otomatik açılan Soğuk Koridor içindeki 42U kabinler.',
    },
    {
      min: 0.555,
      max: 0.678,
      stage: 'BÖLÜM 5 · SOĞUTMA ODASI',
      step: '8 / 11',
      title: 'Plakalı Eşanjör (PHE), VFD Pompalar & Tank',
      desc: 'Sunucu salonundaki CRAH-01..04 ünitelerine 18.5°C soğutulmuş su sağlayan mekanik pompa grubu ve VFD kontrol panosu.',
    },
    {
      min: 0.678,
      max: 0.901,
      stage: 'BÖLÜM 6 · KONTROL MERKEZİ (NOC)',
      step: '9 / 11',
      title: 'Video Wall, Konsollar, Yazıcı & Ana Kapı Çıkışı',
      desc: 'Micro-LED izleme duvarı, operatör masaları ve yazıcı hattını dolaşarak NOC güney kapısından lobiye ve ana girişten açık havaya çıkış.',
    },
    {
      min: 0.901,
      max: 0.957,
      stage: 'BÖLÜM 7 · DIŞ ALTYAPI SAHASI',
      step: '10 / 11',
      title: 'Chiller Sahası (CH-01..03) & ISP Menholleri',
      desc: 'Açık havadan kuzeye yükselerek 3×850 kW Free-Cooling Chiller üniteleri ve yeraltı ISP-A/B fiber menholleri.',
    },
    {
      min: 0.957,
      max: 1.01,
      stage: 'BÖLÜM 7 · BÜYÜK FİNAL',
      step: '11 / 11',
      title: 'Jeneratör, Trafo & Tier-III Kampüs Kuşbakışı',
      desc: '2×2.5 MVA dizel jeneratör, 34.5 kV trafo sahası ve tüm tesisin N+1 yedekli mimarisine üstten genel bakış.',
    },
  ];
  let lastTourStep = '';
  let isScrubbingTour = false;

  function updateTourHud(t) {
    currentTourT = t;
    updateHeroIntroState();
    if (!isScrubbingTour) {
      tourRangeEl.value = String(Math.round(t * 1000));
    }
    btnTourPrev.disabled = t <= 0.015;
    btnTourNext.disabled = t >= 0.985;

    const chapter = TOUR_CHAPTERS.find((c) => t >= c.min && t < c.max) || TOUR_CHAPTERS[TOUR_CHAPTERS.length - 1];
    if (chapter.step !== lastTourStep) {
      lastTourStep = chapter.step;
      tourStageBadgeEl.textContent = chapter.stage;
      tourStepBadgeEl.textContent = chapter.step;
      tourTitleEl.textContent = chapter.title;
      tourDescEl.textContent = chapter.desc;
    }
  }

  // Navigation Controller
  const nav = createNavigationController({
    camera,
    domElement: renderer.domElement,
    colliders,
    doors,
    gates: animatedGates,
    inspectables,
    isSoftwareGl,
    onInspect: showInspector,
    onTourProgress: updateTourHud,
    onModeChange: (nextMode) => {
      currentMode = nextMode;
      updateHeroIntroState();
      const isWalk = nextMode === 'walk';
      const isTour = nextMode === 'tour';
      const isOrbit = nextMode === 'orbit';
      btnModeTour.classList.toggle('active', isTour);
      btnModeOrbit.classList.toggle('active', isOrbit);
      btnModeWalk.classList.toggle('active', isWalk);
      modeReadoutEl.textContent = isTour
        ? 'Rehberli Tur (Scroll)'
        : isWalk
          ? 'Yürüyüş Modu (FPS)'
          : 'Serbest İnceleme';
      tourCardEl.hidden = !isTour;
      walkReticleEl.hidden = !isWalk;
      walkHintEl.hidden = !isWalk;
      touchDpadEl.hidden = !isWalk;
      if ((isWalk || isTour) && roofRemoved) {
        setRoofRemoved(false);
      }
      if (isWalk || isTour) {
        blueprintViewActive = false;
        btnToggleBlueprint.setAttribute('aria-pressed', 'false');
      }
    },
  });

  // Interactive 2D Kroki Controller
  const blueprint = createBlueprintController(krokiCanvas, (wx, wz, roomId) => {
    nav.teleportToPoint(wx, wz);
    if (nav.getMode() === 'orbit') {
      setRoofRemoved(!EXTERIOR_PRESETS.has(roomId));
    }
    presetBtns.forEach((b) => b.classList.toggle('active', b.dataset.preset === roomId));
  });

  // UI Event Handlers
  btnModeTour.addEventListener('click', () => nav.setMode('tour'));
  btnModeOrbit.addEventListener('click', () => nav.setMode('orbit'));
  btnModeWalk.addEventListener('click', () => nav.setMode('walk'));

  btnTourPrev.addEventListener('click', () => nav.stepTour(-1));
  btnTourNext.addEventListener('click', () => nav.stepTour(1));
  tourRangeEl.addEventListener('pointerdown', () => {
    isScrubbingTour = true;
  });
  tourRangeEl.addEventListener('input', () => {
    nav.setTourProgress(Number(tourRangeEl.value) / 1000);
  });
  const stopScrub = () => {
    isScrubbingTour = false;
  };
  tourRangeEl.addEventListener('pointerup', stopScrub);
  tourRangeEl.addEventListener('change', stopScrub);
  tourCardEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      nav.nudgeTour(e.deltaY);
    },
    { passive: false }
  );

  // Start in Stage 1 Guided Tour from the Campus exterior opening angle
  nav.setMode('tour', { reset: true });

  presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.preset;
      presetBtns.forEach((b) => b.classList.toggle('active', b === btn));
      blueprintViewActive = false;
      btnToggleBlueprint.setAttribute('aria-pressed', 'false');

      // When inspecting interior rooms in Orbit mode, auto-lift roof for clear cutaway view
      nav.flyToPreset(key);
      if (nav.getMode() === 'orbit') {
        setRoofRemoved(!EXTERIOR_PRESETS.has(key));
      }
    });
  });

  btnToggleRoof.addEventListener('click', () => {
    setRoofRemoved(!roofRemoved);
  });

  btnToggleBlueprint.addEventListener('click', () => {
    blueprintViewActive = !blueprintViewActive;
    btnToggleBlueprint.setAttribute('aria-pressed', String(blueprintViewActive));
    if (blueprintViewActive) {
      if (nav.getMode() === 'walk') nav.setMode('orbit');
      setRoofRemoved(true);
      nav.flyToPreset('blueprint');
      presetBtns.forEach((b) => b.classList.remove('active'));
    } else {
      setRoofRemoved(false);
      nav.flyToPreset('campus');
      presetBtns.forEach((b) => b.classList.toggle('active', b.dataset.preset === 'campus'));
    }
  });

  const btnCollapseLabel = btnCollapseDock?.querySelector('.dock-collapse-label');
  const btnToggleKrokiLabel = btnToggleKroki?.querySelector('.kroki-toggle-label');

  btnCollapseDock.addEventListener('click', () => {
    const collapsed = dockWrapper.classList.toggle('dock-collapsed');
    btnCollapseDock.setAttribute('aria-expanded', String(!collapsed));
    const labelText = collapsed ? '▴ Kontrolleri Göster' : '▾ Kontrolleri Gizle';
    if (btnCollapseLabel) btnCollapseLabel.textContent = labelText;
    else btnCollapseDock.textContent = labelText;
  });

  btnToggleKroki.addEventListener('click', () => {
    const collapsed = krokiBody.classList.toggle('collapsed');
    btnToggleKroki.setAttribute('aria-expanded', String(!collapsed));
    const labelText = collapsed ? 'Göster' : 'Gizle';
    if (btnToggleKrokiLabel) btnToggleKrokiLabel.textContent = labelText;
    else btnToggleKroki.textContent = labelText;
  });

  // Touch D-Pad wiring
  touchDpadEl.querySelectorAll('button[data-move]').forEach((btn) => {
    const dir = btn.dataset.move;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      nav.setTouchDirection(dir, true);
    });
    const stop = () => nav.setTouchDirection(dir, false);
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('pointercancel', stop);
  });

  // Developer UI Toggle (hidden by default; type `dev` or `dev()` in browser DevTools Console to show/hide controls)
  function syncExploreToggleBtn() {
    const label = devUiEnabled ? 'Tura Dön' : 'Serbest Keşif';
    const title = devUiEnabled
      ? 'Sade rehberli tur görünümüne geri dön'
      : 'Serbest kamera, FPS yürüme ve 2D kat krokisi kontrollerini aç';
    exploreToggleBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(devUiEnabled));
      const labelEl = btn.querySelector('.quick-btn-label');
      if (labelEl) labelEl.textContent = label;
      else btn.textContent = label;
      btn.title = title;
    });
  }

  function setDevUi(enabled) {
    devUiEnabled = Boolean(enabled);
    document.body.classList.toggle('dev-ui', devUiEnabled);
    if (devUiEnabled && (window.innerWidth <= 900 || window.innerHeight <= 540)) {
      if (krokiBody && !krokiBody.classList.contains('collapsed')) {
        krokiBody.classList.add('collapsed');
        btnToggleKroki?.setAttribute('aria-expanded', 'false');
        if (btnToggleKrokiLabel) btnToggleKrokiLabel.textContent = 'Göster';
        else if (btnToggleKroki) btnToggleKroki.textContent = 'Göster';
      }
    }
    syncExploreToggleBtn();
    updateHeroIntroState();
    lastBpX = NaN;
    lastBpYaw = NaN;
    console.info(
      devUiEnabled
        ? '[Veri Merkezi 3D] Geliştirici kontrolleri AÇILDI. Kapatmak için konsola tekrar `dev` yazın.'
        : '[Veri Merkezi 3D] Geliştirici kontrolleri GİZLENDİ. Açmak için konsola `dev` yazın.'
    );
    return devUiEnabled;
  }

  if (btnHeroStart) {
    btnHeroStart.addEventListener('click', () => {
      if (nav.getMode() !== 'tour') nav.setMode('tour');
      nav.setTourProgress(0.032);
    });
  }

  if (btnFinaleOrbit) {
    btnFinaleOrbit.addEventListener('click', () => {
      setDevUi(true);
      nav.setMode('orbit');
    });
  }
  if (btnFinaleWalk) {
    btnFinaleWalk.addEventListener('click', () => {
      setDevUi(true);
      nav.setMode('walk');
    });
  }
  if (btnFinaleRestart) {
    btnFinaleRestart.addEventListener('click', () => {
      if (nav.getMode() !== 'tour') nav.setMode('tour');
      nav.setTourProgress(0);
    });
  }

  syncExploreToggleBtn();
  exploreToggleBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (devUiEnabled) {
        setDevUi(false);
        nav.setMode('tour');
      } else {
        setDevUi(true);
        if (nav.getMode() === 'tour') {
          nav.setMode('orbit');
        }
      }
    });
  });

  const devApi = (force) => {
    const now = performance.now();
    if (typeof force === 'boolean') {
      lastDevToggleMs = now;
      return setDevUi(force);
    }
    if (now - lastDevToggleMs < 80) {
      return devUiEnabled;
    }
    lastDevToggleMs = now;
    return setDevUi(!devUiEnabled);
  };

  Object.defineProperty(window, 'dev', {
    configurable: true,
    enumerable: false,
    get() {
      const now = performance.now();
      if (now - lastDevToggleMs >= 80) {
        lastDevToggleMs = now;
        setDevUi(!devUiEnabled);
      }
      return devApi;
    },
  });

  // Keyboard shortcuts (T/C/F: Modes, 1..9: Zones, R: Roof, K: Top-down Kroki, H: Hide Dock, M: Minimap)
  window.addEventListener('keydown', (e) => {
    if (!devUiEnabled) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.code === 'KeyT') btnModeTour?.click();
    else if (e.code === 'KeyC') btnModeOrbit?.click();
    else if (e.code === 'KeyF') btnModeWalk?.click();
    else if (e.code === 'KeyR') btnToggleRoof?.click();
    else if (e.code === 'KeyK') btnToggleBlueprint?.click();
    else if (e.code === 'KeyH') btnCollapseDock?.click();
    else if (e.code === 'KeyM') btnToggleKroki?.click();
    else {
      const digitMatch = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
      if (digitMatch) {
        const idx = Number(digitMatch[1]) - 1;
        presetBtns[idx]?.click();
      }
    }
  });

  // Resize handler
  const onResize = () => {
    const w = mount.clientWidth || window.innerWidth;
    const h = mount.clientHeight || window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 1.5));
    portalOriginDirty = true;
    finaleOriginDirty = true;
    syncPortalZoomOrigin();
    syncFinaleZoomOrigin();
  };
  window.addEventListener('resize', onResize);

  // Frame Loop with Software-WebGL afterDraw Pacing
  const clock = new THREE.Clock();
  let frameId = 0;
  let nocRedrawAccum = 0;
  let lastZoneText = '';
  let lastBpX = NaN;
  let lastBpZ = NaN;
  let lastBpYaw = NaN;
  let lastGateSum = -1;

  function isDoorOpenNear(dx, dz) {
    for (let i = 0; i < doors.length; i++) {
      const d = doors[i];
      if (Math.abs(d.x - dx) < 0.6 && Math.abs(d.z - dz) < 0.6 && d.openAmount > 0.02) {
        return true;
      }
    }
    return false;
  }

  function updateVisibilityCulling(zoneKey, isInsideClosedBuilding) {
    const extGrp = exterior.exteriorGroup;
    if (roofRemoved) {
      extGrp.visible = true;
      roofTopProps.visible = true;
      zoneGroups.lobby.visible = true;
      zoneGroups.staging.visible = true;
      zoneGroups.noc.visible = true;
      zoneGroups.server.visible = true;
      zoneGroups.power.visible = true;
      zoneGroups.mech.visible = true;
      return;
    }

    if (isInsideClosedBuilding) {
      roofTopProps.visible = false;
      const showExt =
        zoneKey === 'lobby' || zoneKey === 'noc' || (zoneKey === 'power' && isDoorOpenNear(17.82, 9.8));
      extGrp.visible = showExt;

      zoneGroups.lobby.visible =
        zoneKey === 'lobby' || zoneKey === 'noc' || zoneKey === 'staging';
      zoneGroups.noc.visible = zoneKey === 'noc' || zoneKey === 'lobby' || zoneKey === 'server';
      zoneGroups.staging.visible =
        zoneKey === 'staging' ||
        zoneKey === 'lobby' ||
        zoneKey === 'server' ||
        (zoneKey === 'power' && isDoorOpenNear(9.0, 9.1));
      zoneGroups.server.visible =
        zoneKey === 'server' ||
        zoneKey === 'noc' ||
        zoneKey === 'staging' ||
        (zoneKey === 'power' && isDoorOpenNear(9.0, -3.9)) ||
        (zoneKey === 'mech' && isDoorOpenNear(-7.0, -9.0));
      zoneGroups.power.visible =
        zoneKey === 'power' ||
        (zoneKey === 'staging' && isDoorOpenNear(9.0, 9.1)) ||
        (zoneKey === 'server' && isDoorOpenNear(9.0, -3.9));
      zoneGroups.mech.visible = zoneKey === 'mech' || (zoneKey === 'server' && isDoorOpenNear(-7.0, -9.0));
      return;
    }

    // Outside with closed roof: hide solid interior rooms, keep lobby/noc if visible from front/west exterior
    extGrp.visible = true;
    roofTopProps.visible = true;
    const frontExterior = camera.position.z > -4 || camera.position.x < -8;
    zoneGroups.lobby.visible = frontExterior;
    zoneGroups.noc.visible = frontExterior;
    zoneGroups.staging.visible = false;
    zoneGroups.server.visible = false;
    zoneGroups.power.visible = false;
    zoneGroups.mech.visible = false;
  }

  function afterDraw(cb) {
    const gl = renderer.getContext();
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (state === gl.UNSIGNALED) {
        frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        frameId = window.setTimeout(cb, 80);
      }
    };
    frameId = window.setTimeout(poll, 5);
  }

  function tick() {
    const dt = clock.getDelta();
    const elapsed = clock.elapsedTime;

    const yawRad = nav.update(dt);

    // Adjust visibility culling for closed rooms / exterior before rendering
    const zoneKey = getZoneKeyAt(camera.position.x, camera.position.z);
    const isInsideClosedBuilding = !roofRemoved && zoneKey !== null && camera.position.y < 5.35;
    updateVisibilityCulling(zoneKey, isInsideClosedBuilding);
    audio.update(dt, {
      camX: camera.position.x,
      camY: camera.position.y,
      camZ: camera.position.z,
      zoneKey,
      doors,
    });

    // Update cached shadow map only when exterior gates are actively moving
    if (sunLight.castShadow && exterior.exteriorGroup.visible) {
      let gateSum = 0;
      for (let i = 0; i < animatedGates.length; i++) {
        gateSum += animatedGates[i].openAmount;
      }
      if (Math.abs(gateSum - lastGateSum) > 0.002) {
        lastGateSum = gateSum;
        renderer.shadowMap.needsUpdate = true;
      }
    }

    // Spin exterior chiller condenser fans only when exterior is visible
    if (exterior.exteriorGroup.visible) {
      const fanSpin = dt * 6.5;
      for (let i = 0; i < animatedFans.length; i++) {
        animatedFans[i].rotation.y += fanSpin;
      }
    }

    // Only update & draw cabinet LEDs when Server Hall, NOC, or Roof Cutaway is active
    const wantLeds =
      roofRemoved || zoneGroups.server.visible || zoneKey === 'noc';
    updateLeds.setActive(wantLeds);
    if (wantLeds) {
      updateLeds(elapsed);
    }

    let envTarget = 1.0;
    let hemiTarget = 0.72;
    let fillTarget = 0.55;
    let sunTarget = 1.85;

    if (isInsideClosedBuilding) {
      envTarget = 1.2;
      hemiTarget = 1.2;
      fillTarget = 0.62;
      sunTarget = zoneKey === 'lobby' ? 1.85 : 0.75;
    }

    const blend = Math.min(1, dt * 8);
    scene.environmentIntensity += (envTarget - scene.environmentIntensity) * blend;
    hemiLight.intensity += (hemiTarget - hemiLight.intensity) * blend;
    fillLight.intensity += (fillTarget - fillLight.intensity) * blend;
    sunLight.intensity += (sunTarget - sunLight.intensity) * blend;

    // Refresh NOC video wall telemetry twice per second only when NOC zone group is visible
    nocRedrawAccum += dt;
    if (nocRedrawAccum >= 0.5) {
      nocRedrawAccum = 0;
      if (zoneGroups.noc.visible) {
        nocWallManager.update(elapsed);
      }
    }

    // Update live zone indicator & 2D Kroki minimap (only redraw 2D canvas when camera moved)
    const currentZone = getZoneNameAt(camera.position.x, camera.position.z);
    if (currentZone !== lastZoneText) {
      lastZoneText = currentZone;
      zoneLabelEl.textContent = currentZone;
    }
    if (devUiEnabled && !krokiBody.classList.contains('collapsed')) {
      if (
        Number.isNaN(lastBpX) ||
        Math.abs(camera.position.x - lastBpX) > 0.02 ||
        Math.abs(camera.position.z - lastBpZ) > 0.02 ||
        Math.abs(yawRad - lastBpYaw) > 0.004
      ) {
        lastBpX = camera.position.x;
        lastBpZ = camera.position.z;
        lastBpYaw = yawRad;
        blueprint.render(camera.position.x, camera.position.z, yawRad);
      }
    } else {
      lastBpX = NaN;
    }

    renderer.render(scene, camera);

    if (isSoftwareGl) {
      afterDraw(tick);
    } else {
      frameId = requestAnimationFrame(tick);
    }
  }

  tick();

  function disposeSceneResources() {
    const disposedGeos = new Set();
    const disposedMats = new Set();
    const disposedTexs = new Set();
    scene.traverse((obj) => {
      if (obj.geometry && !disposedGeos.has(obj.geometry)) {
        disposedGeos.add(obj.geometry);
        obj.geometry.dispose();
      }
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        mats.forEach((mat) => {
          if (!mat || disposedMats.has(mat)) return;
          disposedMats.add(mat);
          for (const key of Object.keys(mat)) {
            const val = mat[key];
            if (val && val.isTexture && !disposedTexs.has(val)) {
              disposedTexs.add(val);
              val.dispose();
            }
          }
          mat.dispose();
        });
      }
    });
    if (scene.environment && !disposedTexs.has(scene.environment)) {
      scene.environment.dispose();
    }
    clearTextureCache();
    sharedGeoPool.clear();
  }

  window.addEventListener('beforeunload', () => {
    cancelAnimationFrame(frameId);
    clearTimeout(frameId);
    window.removeEventListener('resize', onResize);
    audio.dispose();
    nav.dispose();
    exterior?.dispose?.();
    disposeSceneResources();
    renderer.dispose();
  });
}

init();
