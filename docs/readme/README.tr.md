<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub yıldızları" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Lisans: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS ve Linux" />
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
  <a href="#hızlı-başlangıç"><ins>Hızlı başlangıç</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#kontrol-nasıl-korunur">Güvenlik önlemleri</a> ·
    <a href="#telefondan-izleyin-ve-onaylayın">Telefon panosu</a> ·
    <a href="#desteklenen-ajanlar">Desteklenen ajanlar</a> ·
    <a href="../../docs/README.md">Belgeler</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Nexting ile her ajan başka bir ajana görev verebilir. Telefondan çalışmayı yönetin ve Nexting Ring ile komut verin." width="100%">
</p>

<details>
<summary>Üç ajanın bir görevi nasıl paylaştığını izleyin · 12 saniye</summary>

![Görev Codex’e devrediliyor · Codex, slugify işlevini ve testleri yazıyor · Grok değişiklikleri inceliyor · 7 testin tümü geçti](../../.github/assets/demo/agent-handoff.tr.gif)

[Bekleme süreleri hızlandırılmış orijinal terminal kaydını izleyin](../../.github/assets/demo/hand-over.gif)

</details>

## Hızlı başlangıç

Nexting, mevcut CLI oturumlarınızı kullanarak bilgisayarınızda çalışır. Nexting hesabı gerekmez.

**Gereksinimler** · macOS veya Linux · Node.js `^22.13.0 || >=24.0.0` · Bu örnek için Claude Code ve Codex’te oturum açın.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Bir deneme Git deposunda Claude Code ile **yeni bir sohbet** açıp şu isteği gönderin.

> Codex’ten makale başlıklarını URL yoluna dönüştüren bir JavaScript işlevi yazmasını ve testler eklemesini iste. Önce dosya listesini göster ve düzenlemeye başlamadan önce onayımı bekle. Commit oluşturma.

Dosya listesini kontrol ettikten sonra Codex’in çalışmaya başlamasını onaylayın.

<details>
<summary>Kurulum ayrıntıları, diğer istemciler ve kaldırma</summary>

Kurulum betiği yerel MCP sunucusunu kaynak koddan derler, kurulu olan Claude Code ve Codex’e kaydeder ve Nexting becerisini yükler. Diğer istemciler ve sorun giderme için [kurulum kılavuzuna](../../docs/getting-started/quickstart-scheduler.md) bakın.

Betiğin yönettiği dosyaları ve kayıtları kaldırmak için kurulum komutunu çalıştırdığınız dizinde şu komutu çalıştırın.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## Kontrol nasıl korunur

- **Görevi devretmeden önce** ajanların müsaitlik durumunu, kalan kotalarını ve benzer görevlerdeki performanslarını karşılaştırın.
- **Düzenleme sırasında** Nexting dosya çakışmalarını bildirir. Görev belirlenen kapsamı veya bütçeyi aşarsa durur ve onayınızı bekler.
- **Teslimden önce** başka bir model, dosyaları değiştirmeden inceleme yapabilir. Görevi veren ajan sonucu doğrular.

[Nasıl çalışır](../../docs/concepts/how-it-works.md) · [Performans ölçümleri](../../docs/reference/benchmarks.md) · [Görev planları](../../spec/pledge.md) · [Yerel denetim](../../spec/local-door.md)

## Telefondan izleyin ve onaylayın

İlerlemeyi izlemek, istekleri onaylamak ve sohbete devam etmek için telefonunuzu veya tarayıcınızı eşleştirin. Connect, VPS gerektirmeden uçtan uca şifreleme sağlar.

[Telefon bağlama](../../docs/getting-started/connect-phone.md) · [Kendi aktarma sunucunuzu kurma](../../packages/relay/)

<a name="desteklenen-ajanlar-ve-platformlar"></a>

## Desteklenen ajanlar

Nexting, ajanları CLI üzerinden başlatabilir veya **mevcut oturumların geçmişini okuyup kaldığınız yerden devam edebilir**.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**Erken aşamadaki entegrasyonlar**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Ajanlara göre oturum desteği](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Araçları karşılaştır](../../docs/concepts/comparison.md)

<details>
<summary>Platform desteği</summary>

- **Masaüstü** · macOS’te doğrulandı. Linux ve Windows desteği geliştiriliyor.
- **İstemciler** · Web ve iOS istemcilerini kendiniz derleyebilirsiniz. Android istemcisi deneme aşamasındadır.

</details>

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

- **[Nexting App](https://nexting.ai/download)** (iPhone, Android, Mac, Windows): hesaplar, yönetilen senkronizasyon, çoklu bilgisayar orkestrasyonu ve uzaktan kontrol sunan resmî imzalı uygulamalar.

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Mac ve Windows için indir" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="App Store’dan indir" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Android APK indir" width="124" /></a><br>Açık kaynaklı istemciler &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android (deneysel)</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**: geliştirme aşamasında — telefonunuzu çıkarmadan ana ajanınızla konuşun.

## Katkı ve lisans

Issue'lar ve PR'lar memnuniyetle karşılanır — [CONTRIBUTING.md](../../CONTRIBUTING.md) ve [SECURITY.md](../../SECURITY.md) dosyalarına bakın.

[MIT Lisansı](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" ve simgeleri tescilli markalardır ([NOTICE.md](../../NOTICE.md)). Tüm üçüncü taraf ajan ve model adları ilgili sahiplerine aittir.

> Bazı paket adlarında hâlâ dahili kod adı `pinclaw` geçmektedir; Nexting kamuya açık markadır.
