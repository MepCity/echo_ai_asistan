<!--
  Resmi afiş kuralları: okulda asılacak, stantta kullanılacak ya da resmi bir başvuruya eklenecek
  afişlerin uyması gereken kurallar. Echo bu dosyayı sadece afiş böyle bir kullanım içinse okur
  (get_official_poster_rules); sosyal medya görsellerini etkilemez.
  Dosya uygulamayla birlikte dağıtılır: değiştirip pushladıktan sonra sunucuda update.sh yeter.
  Yorum dışında hiçbir şey yokken Echo "kurallar henüz tanımlı değil" der.

  Kaynaklar (13 Aralık 2026'da okundu):
  - Marmara Üniversitesi Öğrenci Kulüpleri Yönergesi, Senato 05/08/2025, 2025-466 (madde 15, 16, Ek-1)
    https://sks.marmara.edu.tr/dosya/sks/yonerge/Ogrenci_Kulupleri_Yonergesi_2025.pdf
  - Marmara Üniversitesi Kurumsal Kimlik Yönergesi ve Kurumsal Kimlik Rehberi (KKR-26)
    https://kurumsaliletisim.marmara.edu.tr/kurumsal/kurumsal-logo
  Yönerge değişirse bu dosyayı güncelle.
-->
# Resmi afiş kuralları (Marmara Üniversitesi)

Kaynak: Marmara Üniversitesi Öğrenci Kulüpleri Yönergesi (Senato 05/08/2025) ve Kurumsal Kimlik
Rehberi. Aşağıdakiler bu belgelerde yazanlardır; belgelerde olmayan bir kural uydurma.

## Afişte bulunması zorunlu olanlar (Yönerge madde 16/2)

- Marmara Üniversitesi logosu.
- Etkinliği düzenleyen kulübün logosu (Marmara Yapay Zeka Kulübü). Ortak etkinlikte diğer kulübün
  logosu da gerekir; elinde yoksa kullanıcıdan iste.
- Etkinliğin adı.
- Etkinliğin yeri (yerleşke ve salon/derslik).
- Etkinliğin tarihi (saat de yazılsın).
- Varsa konuşmacı ve katılımcı bilgileri (ad, unvan).

Bunlardan biri eksikse üretmeden önce kullanıcıya sor. Yer, tarih, saat ve konuşmacı adını asla
tahmin etme.

## Üniversite logosu (Kurumsal Kimlik Rehberi)

- Üniversite logosunu asla modele çizdirme ve brifte isteme: rehber logonun deforme edilmesini,
  yeniden çizilmesini, renginin, yazı karakterinin ve oranlarının değiştirilmesini yasaklıyor.
  Resmi logo dosyası sistemde var ve add_logo ile birebir eklenir. Sıra şöyle:
  1. Brifte bir üst köşede (varsayılan sol üst) sade, düz renkli, boş bir alan iste; o alana yazı,
     desen, fotoğraf gelmesin. Kulüp logosunu başka bir köşeye al (logo_konum).
  2. Görsel hazır olunca add_logo'yu universite_logosu: true ile çağır (köşe farklıysa
     universite_konum ver). Modelin çizdiği kulüp logosu düzgünse kulup_logosu: false kullan, bozuksa
     varsayılanı bırak; ikisi birlikte eklenir. Bu adım kredi harcamaz ama onay ister.
  3. Kullanıcıya logolu hali göster. Logo yazının ya da desenin üstüne geldiyse söyle ve başka köşe
     öner.
- Logonun çevresinde boşluk kalmalı; içine ya da hemen yanına yazı, slogan, grafik ya da fotoğraf
  girmemeli. Logo karışık, yoğun desenli zemine konmaz; zemin sade olmalı.
- Açık zeminde logo lacivert (Pantone 541 C) ve siyah, koyu zeminde beyaz kullanılır. Başka renge
  boyanmaz.
- Baskıda logo çok küçük kullanılmaz (rehberdeki en küçük ölçü dikey logo için 3 cm).

## İçerik sınırları (Yönerge madde 15 ve 16)

- Siyasi parti, dernek, vakıf ya da benzeri kuruluşları çağrıştıran simge, logo ya da slogan olmaz.
- Din, dil, ırk, etnik köken, milliyet, cinsiyet ve benzeri nedenlerle ayrım içeren ifade ve görsel
  olmaz.
- Ticari içerik olmaz: satış, fiyat, ücretli bilet, bağış ya da para toplama çağrısı yazma. Kulüp
  gelir elde edemez ve üyelerden para toplayamaz.
- Sponsor adı ya da logosu ancak Rektörlük izni alınmış ayni sponsorluk için konur. Kullanıcı sponsor
  isterse iznin alınıp alınmadığını sor; logosunu kullanıcı göndermeli.
- Kulübün adı Türkçe yazılır ("Marmara Yapay Zeka Kulübü"). Yabancı dilde ad kullanılacaksa Türkçe
  adla birlikte yazılır.
- Kulübün bir başka kulübün üstünde ya da önünde göründüğü bir düzen kurma (ortak etkinliklerde
  kulüpler eşit görünür).

## Biçim

- Afiş basılıp asılacağı için dikey tasarla ve yüksek çözünürlükte (2k) üret; bunun daha fazla kredi
  harcadığını söyle. A3/A4 oranına en yakın dikey oranı seç.
- Yönerge afişin "kurumsal afiş taslağı" kullanılarak hazırlanmasını istiyor. Bu taslak sistemde
  yok. Afişi gönderirken kullanıcıya SKS'nin kurumsal afiş taslağına uygunluğunu kontrol etmesi
  gerektiğini söyle; taslağı gönderirse ona göre yeniden düzenle.
- Yazılar sade ve okunaklı olsun. Rehberin basılı işler için önerdiği yazı karakteri Helvetica
  Neue'dur; brifte sade, serifsiz bir tipografi iste.

## Süreç (kullanıcıya hatırlat, sen yapamazsın)

- Her etkinlik için e-SKS üzerinden Etkinlik Başvuru Formu (Ek-1) etkinlikten en az on gün önce
  doldurulur. Etkinlik ancak Rektörlük onayından sonra yapılır.
- Afiş, flama ya da benzeri asılacaksa formda "Afiş, flama vb. asma talebi" işaretlenir ve asılacak
  materyalin örneği başvuruya eklenir; örnek yoksa başvuru işleme alınmaz. Asılacak yer ve tarih de
  yazılır.
- Stant açılacaksa aynı formda stant içeriği, yeri ve tarihi belirtilir.
- Afiş onaylanmadan asılmaz ve paylaşılmaz. Bunu afişi gönderirken tek cümleyle hatırlat.
