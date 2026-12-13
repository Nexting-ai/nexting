<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub yıldızları" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Lisans: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS ve Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Claude Code ile çalışır" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Codex ile çalışır" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Cursor ile çalışır" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Grok ile çalışır" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.pt.md">Português</a> · <a href="README.ru.md">Русский</a> · <strong>Türkçe</strong></sub>
</p>

<h2 align="center">Zaten çalıştırdığınız ajanlar için canlı planlama.</h2>

<p align="center">
  Açık kaynak. Ajanınıza ajanları sizin gibi planlama gücü verin — her birinin canlı bağlamını okur ve her görevi o işi en iyi bilen ajana verir.<br>
  Telefonunuzdan ya da yüzüğünüzden tek bir cümle yeter: daha az bilişsel yük, önemli olana daha çok dikkat.
</p>

<h3 align="center">
  <a href="#hızlı-başlangıç"><ins>Hızlı başlangıç</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#kontrol-nasıl-korunur">Güvenlik önlemleri</a> ·
    <a href="#telefondan-izleyin-ve-onaylayın">Telefon panosu</a> ·
    <a href="#desteklenen-ajanlar-ve-platformlar">Uyumluluk</a> ·
    <a href="../../docs/README.md">Belgeler</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — bilgisayarda çoklu ajan planlaması, telefondan kontrol ve giyilebilir cihazla giriş" width="100%">
</p>

<details>
<summary>Claude Code terminalinin 45 saniyelik kurgusuz ham kaydını izleyin</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Claude Code'da kurgusuz terminal kaydı: işi Codex'e devretme, verdiği taahhüdü inceleme ve başka bir modelin incelediği sonucu geri alma" width="100%">
</p>
<p align="center"><sub>Gerçek bir projede kaydedildi (4 dakikalık bekleme 14× hızlandırıldı): Codex 2 dosyalık bir kapsam bildiriyor, özelliği ve testleri yazıyor, Grok Build salt okunur inceleme yapıyor ve Claude 7/7 testin geçtiğini doğruluyor.</sub></p>
</details>

---

Birden fazla kodlama ajanına para ödüyorsanız, muhtemelen her hafta aynı üç sorunla karşılaşıyorsunuz:

- **Boşa giden kota**: Claude çarşamba günü limite dayanırken Codex ya da Grok'un penceresinin büyük kısmı hâlâ duruyor — ve bağlamı terminaller arasında kopyalayıp yapıştırmak çabucak bıktırıyor.
- **Paralel düzenlemeler çakışıyor**: Aynı repoda birden fazla ajan çalıştığında hiçbiri diğerlerinin hangi dosyalara dokunduğunu bilmiyor.
- **Masaya bağlı kalmak**: Uzun görevler 5–10 dakika sürüyor; masadan kalkınca bir onay adımını kaçırıyor ya da bir düzenlemenin rotadan çıkmasına göz yumuyorsunuz.

**Nexting**, açık kaynaklı ve yerel çalışan bir planlama katmanıdır (MIT, **Nexting hesabı gerekmez — kendi makinenizde, kendi CLI oturumlarınızla çalışır**). Zaten kullandığınız ajana kurun ve şunları elde edin:

- **Ekibin canlı kotası ve gerçek performans geçmişi**: Hangi ajanların kurulu olduğunu, her birinin 5 saatlik ve haftalık kotasından ne kadar kaldığını, kimin meşgul olduğunu, ayrıca her ajanın görev türüne göre ilk denemede başarı oranını ve toplam maliyetini görün — hepsi yerelde, tek bir ek model çağrısı yapılmadan hesaplanır.
- **Kapsamlı görev devri ve modeller arası inceleme**: Bir dosyayı düzenlemeden önce işi alan ajan hedefini, süre tahminini ve tam dosya listesini bildirir. Dosya çakışmaları otomatik olarak işaretlenir; kapsam dışı ya da bütçeyi aşan düzenlemeler onayınızı bekler; sonuç teslim edilmeden önce başka bir model diff'i salt okunur olarak inceler.
- **Telefon panosu ve uzaktan onay**: Açık kaynaklı mobil veya web istemcisini uçtan uca şifrelemeyle eşleyin — VPS gerekmez — ve masadan uzaktayken ilerlemeyi canlı izleyip onay adımlarını yanıtlayın.

## Hızlı başlangıç

**Gereksinimler**: macOS veya Linux · Node.js `^22.13.0 || >=24.0.0` · kendi hesaplarınızla oturum açılmış en az iki desteklenen kodlama ajanı CLI'ı (ör. Claude Code ve Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Kurulum betiği yerel MCP sunucusunu derler, Claude Code ve Codex'e kaydeder ve Nexting Skill'ini kurar (derlenen CLI ayrıca `nexting-mcp install` / `uninstall` komutlarını destekler; kaldırmak için `sh nexting/skills/nexting/install.sh --uninstall` çalıştırın).

Deneme amaçlı bir Git projesinde Claude Code ile **yeni bir sohbet** başlatın. İkinci istekten sonra dosya listesini kontrol edin, planı onaylayın ve üçüncü istekten önce testlerin bitmesini bekleyin.

- *“Hangi ajanların kotası kaldı? Nexting kimlere görev atadı?”*
- *“Codex’ten JavaScript ile bir slugify işlevi ve node:test ile testler yazmasını iste. Önce dosya listesini göster, yazmaya başlamadan onayımı bekle. Commit yapma.”*
- *“Yeni dosyalar dahil slugify değişikliklerini başka bir modele salt okunur olarak incelet.”*
- *“Başka bir ajandan slugify için bağımsız bir Unicode destek planı iste. Dosyaları değiştirmeden tasarımları karşılaştır.”*

> Diğer MCP istemcileri için elle kurulum ve proxy/soğuk başlatma sorunlarının giderilmesi: [Planlayıcı hızlı başlangıç](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## Kontrol nasıl korunur

```text
you ──► your lead agent (Claude Code / Codex / ...)
             │  nexting_status     live quota, busy state, per-kind accuracy
             │  nexting_dispatch   self-contained task + repo + owner + token budget
             ▼
       local scheduler (scope checks, file-clash detection, local ledger)
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     each runs locally under its own login
    │
    └─ state scope ► implement ► independent review ► verified result back to lead
```

> **Ne zaman devretmeli, ne zaman doğrudan yapmalı:**
> 2 dakikalık hızlı bir düzenlemeyi doğrudan aktif ajanınıza bırakın. Çoklu ajan devri asıl gücünü **kendi içinde bütün modüllerde, paralel iş kollarında, birden fazla aboneliğin kotasını dengelemede ve modeller arası bağımsız incelemelerde** gösterir (hafif, salt okunur sorgular otomatik olarak tek adımlı hızlı yoldan gider).
> Taahhüt biçimi ve yerel kontrol soketi açık spesifikasyonlardır ([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). Ayrıntılar için [Nasıl çalışır](../../docs/concepts/how-it-works.md) ve [Benchmark'lar](../../docs/reference/benchmarks.md) sayfalarına bakın.

## Telefondan izleyin ve onaylayın

Açık kaynaklı mobil veya tarayıcı istemcisini eşleyerek terminalinizdeki MCP görevlerinin yazdığı **yerel kayıt defterinin birebir aynısını** (`~/.nexting-harness/scheduler`) görün — ilerlemeyi kontrol edin, onay adımlarını yanıtlayın ve oturumlara her yerden devam edin:

- **Sıfır VPS (Connect bootstrap)**: Relay kendi bilgisayarınızda çalışır; hafif bir Cloudflare Worker (`packages/connect/`) ise sabit bir HTTPS tünel URL'si sağlar. Prompt'lar, diff'ler ve taahhütler uçtan uca şifreli kalır ve bootstrap katmanında asla çözülmez; yeniden başlatmalardan sonra tekrar tarama gerekmeden bağlantı kurulur.
- **Kendi VPS'iniz / Tailscale**: `packages/relay/` paketini kendi Docker sunucunuzda çalıştırın ya da hiçbir üçüncü taraf olmadan `tailscale serve` ile özel olarak erişime açın.

Kurulum adımları ve iOS/Android derleme talimatları: [Telefon bağlama](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## Desteklenen ajanlar ve platformlar

| Alan | Durum | Ayrıntılar |
| --- | --- | --- |
| **Kodlama ajanları** | **Destekleniyor** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Diğer ACP / CLI ajanları** | **Keşif / geliştiriliyor** | Antigravity, Hermes, OpenClaw, DeepSeek Harness ve ACP uyumlu her ajan |
| **Masaüstü ve planlayıcı** | **macOS'ta doğrulandı** | Linux ve Windows desteği geliştiriliyor |
| **Yardımcı istemciler** | **Web ve iOS derlenebilir** | Tarayıcı istemcisi ve kendiniz derlediğiniz iOS istemcisi; Android istemcisi deneysel |

Motor bazında ayrıntılı doğrulama kanıtları ve açık yeterlilik maddeleri için [Uyumluluk matrisine](../../docs/reference/compatibility.md) bakın. Nexting'in `agent-cast`, Orca, T3 Code ve Autoloop ile karşılaştırması için [Farkı ne](../../docs/concepts/comparison.md) sayfasına göz atın.

## Bu repoda neler var

| Alan | Yollar | Ne işe yarar |
| --- | --- | --- |
| **Ajan girişi (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Claude Code / Codex için Skill ve yerel MCP sunucusu (`install` / `uninstall` destekler) |
| **Planlayıcı çekirdeği** | [packages/harness/](../../packages/harness/README.md) | Kota takibi, kapsam/taahhüt kontrolleri, dosya çakışması tespiti, bağımsız inceleme ve token kayıt defteri |
| **Yerel bridge ve adaptörler** | [packages/bridge/](../../packages/bridge/README.md) | Yerel CLI ve ACP ajan adaptörleri ile yerel denetleyici daemon |
| **Telefon tüneli ve relay** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | VPS gerektirmeyen tünel bootstrap'i, E2EE relay ve kendi sunucunuzda barındırılan APNs ağ geçidi ([Telefon bağlama](../../docs/getting-started/connect-phone.md)) |
| **Açık yardımcı istemciler** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | Tarayıcı panosu ve kendiniz derlediğiniz mobil istemciler |

<details>
<summary>Açık spesifikasyonlar, benchmark'lar, açık kaynak ile ticari kısım arasındaki sınırlar ve donanım / ekosistem modülleri</summary>

- **Spesifikasyonlar ve benchmark'lar**: [spec/](../../spec/) (taahhüt ve yerel kontrol spesifikasyonları) · [bench/](../../bench/) (yeniden üretilebilir yönlendirme ve güvenlik önlemi benchmark'ları)
- **Karşılaştırmalar ve sınırlar**: [Farkı ne](../../docs/concepts/comparison.md) · [Açık kaynak ile ticari kısım arasındaki sınırlar](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **Donanım ve ekosistem**: [devices/](../../devices/) (açık donanım cihaz SDK'sı) · [hardware-opensource/](../../hardware-opensource/) (kendin yap sesli PIN) · [plugin/](../../plugin/) (OpenClaw kanal eklentisi)

</details>

## Resmî uygulamalar ve donanım

Tek bir geliştiricinin kendi bilgisayarında ajanları planlaması ve denetlemesi için gereken her şey burada MIT lisansıyla sunuluyor. İmzalı resmî uygulamaları, birden çok bilgisayar arasında bulut orkestrasyonunu, uzak masaüstü kontrolünü, yönetilen model faturalandırmasını ya da giyilebilir cihazla sesli girişi tercih ediyorsanız:

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): hesaplar, yönetilen senkronizasyon, çoklu bilgisayar orkestrasyonu ve uzaktan kontrol sunan resmî imzalı uygulamalar.
- **[Nexting Ring](https://nexting.ai/ring)**: geliştirme aşamasında — telefonunuzu çıkarmadan ana ajanınızla konuşun.

## Katkı ve lisans

Issue'lar ve PR'lar memnuniyetle karşılanır — [CONTRIBUTING.md](../../CONTRIBUTING.md) ve [SECURITY.md](../../SECURITY.md) dosyalarına bakın.

[MIT Lisansı](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" ve simgeleri tescilli markalardır ([NOTICE.md](../../NOTICE.md)). Tüm üçüncü taraf ajan ve model adları ilgili sahiplerine aittir.

> Bazı paket adlarında hâlâ dahili kod adı `pinclaw` geçmektedir; Nexting kamuya açık markadır.
