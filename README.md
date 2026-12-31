# Uangku 2

Duplikat terpisah dari [Uangku](https://github.com/wakhidafifi/keuangan), dipakai di https://wakhidafifi.github.io/uangku-2/. Data, tema, cache dan pengaturannya terpisah dari Uangku walaupun keduanya berada di wakhidafifi.github.io: database `uangku-2`, cache `uangku-2-…`, dan kunci `uangku-2-theme` serta `uangku-2-privacy`. Backup dari Uangku bisa dipulihkan di sini, begitu pula sebaliknya.

Aplikasi untuk mencatat pemasukan dan pengeluaran bulanan, penghasilan dan tagihan rutin, serta aset (tabungan dan dompet digital, emas, saham, kripto, lainnya). Bentuknya PWA, yaitu aplikasi web yang dipasang ke layar utama HP. Aplikasi ini bisa dipakai tanpa internet.

- **Beranda fokus ke bulan ini:** angka besar **Uangku** adalah sisa pemasukan dikurangi pengeluaran bulan berjalan, dengan pemasukan (hijau) dan pengeluaran (merah) di bawahnya. Sapaannya memakai nama Anda (ditanyakan saat pertama dibuka, bisa diubah di **Lainnya**), dengan kucing yang tersenyum selama uang masih banyak dan panik saat pengeluaran mendekati pemasukan. Kekayaan bersih ada di tab **Aset**.
- **Ke mana uangmu pergi?** Di Beranda, kategori pengeluaran diurutkan dari yang terbesar untuk 1, 3, 6 bulan atau 1 tahun, lengkap dengan persentase dan naik/turunnya dibanding periode sebelumnya, plus 5 pengeluaran terbesar. Ketuk kategori untuk melihat grafik per bulan dan semua transaksinya.
- **Pindah uang:** di form Catat pilih **Pindah**, misalnya BSI → OVO, Mandiri → Tunai, atau BSI → Emas. Saldo asal berkurang dan tujuan bertambah; biaya transfer opsional dicatat sebagai pengeluaran. Pindah uang tidak dihitung sebagai pemasukan atau pengeluaran.
- **Emas, saham dan kripto dengan riwayat beli/jual:** setiap pembelian dicatat dengan jumlah dan harganya, dan harga rata-rata dihitung ulang otomatis. Nilai sekarang memakai harga otomatis atau harga manual (harga jual hari ini), lengkap dengan untung/rugi. Pembelian bisa langsung dipotong dari rekening.
- **Data hanya di HP.** Semua tersimpan di IndexedDB browser dan tidak dikirim ke server mana pun.
- **Harga otomatis:** emas dan kripto diambil dari CoinGecko saat ada internet. Yang dikirim hanya nama koin, misalnya `bitcoin`. Harga emas diambil dari Tether Gold (XAUT, 1 token = 1 troy ounce emas) lalu dihitung per gram dalam Rupiah. Selisih harga untuk emas batangan bisa diatur di **Lainnya**.
- **Potongan admin bank:** isi potongan per bulan dan tanggalnya di tiap tabungan. Potongan tercatat otomatis sebagai pengeluaran *Biaya Admin Bank* dan mengurangi saldo, mulai sehari setelah diisi. Potongan ini juga tampil di menu Rutin.
- **Target tabungan** (menu **Target**): menikah, DP rumah, mobil, motor, umrah, dan lain-lain. Setiap target punya jumlah, bulan target, progres, kebutuhan per bulan, status sesuai jadwal atau tertinggal, serta setoran otomatis bulanan bila mau. Satu target bisa memakai **beberapa tempat sekaligus**, misalnya rekening khusus menikah ditambah tabungan emas menikah. Tiap tempat dihitung **seluruhnya** (saldo rekening, atau nilai emas/saham/kripto dengan harga sekarang) atau sebagai **kantong** di dalam tabungan yang ada (disisihkan saja, total kantong tidak boleh melebihi saldo).
- **Sembunyikan nominal:** tombol mata di kanan atas mengubah semua nominal Rupiah menjadi Rp •••••, termasuk di grafik dan detail. Pilihan ini diingat, dan ekspor Excel tetap berisi angka lengkap.
- **Harga saham diisi manual.** Sumber harga saham IDX yang gratis (Yahoo, Stooq) tidak mengizinkan diakses langsung dari browser.
- **Ekspor Excel** (.xlsx) dengan sheet Ringkasan, Aset, Transaksi, Beli & Jual, Bulanan, Per Kategori, Rutin, Target, Setoran Target dan Riwayat Kekayaan.
- **Backup dan pulihkan** lewat file .json.
- **5 tema warna** di **Lainnya → Tema**: Netral (bawaan: abu-abu saat mode terang, putih saat mode gelap), Hijau, Ungu, Biru dan Emas. Terang atau gelapnya mengikuti pengaturan HP.

## Memasang di HP

Agar bisa dipasang dan dipakai offline, aplikasi harus dibuka lewat **HTTPS**. Cara termudah dan gratis:

**GitHub Pages**
1. Buat repository baru di GitHub, misalnya `keuangan`.
2. Upload isi folder ini: `index.html`, `manifest.webmanifest`, `sw.js`, serta folder `css/`, `js/` dan `icons/`.
3. Buka **Settings → Pages**, pilih **Deploy from a branch**, branch `main`, folder `/ (root)`.
4. Setelah sekitar satu menit, alamatnya muncul, misalnya `https://namaanda.github.io/keuangan/`.

**Netlify Drop** (tanpa akun GitHub): buka app.netlify.com/drop lalu seret folder ini ke halamannya.

Di Galaxy S25 Ultra:
1. Buka alamat tadi di **Chrome** atau **Samsung Internet**.
2. Pilih menu ⋮ → **Tambahkan ke layar utama** (di Samsung Internet: ≡ → **Tambahkan halaman ke** → **Layar Utama**).
3. Buka aplikasi dari ikon di layar utama. Mulai saat ini aplikasi bisa dipakai tanpa internet.

> Data tersimpan per alamat dan per browser. Kalau alamatnya diganti atau data browser dihapus, isinya hilang. Karena itu, simpan backup secara berkala lewat **Lainnya → Backup data**.

Kode di repository publik hanya berisi aplikasinya. Data keuangan Anda tidak pernah ikut ter-upload.

## Mencoba di PC

```bash
node tools/serve.mjs      # http://localhost:8080
npm test                  # tes logika dan ekspor Excel
node tools/make-icons.mjs # membuat ulang ikon dari icons/source.png
```

`serve.mjs` juga mencetak alamat LAN, sehingga aplikasi bisa dicoba dari HP di Wi-Fi yang sama. Lewat HTTP biasa seperti ini, aplikasi belum bisa dipasang atau dipakai offline.

## Mengubah aplikasi

- Tidak ada build dan tidak ada dependensi: cukup HTML, CSS dan JavaScript modul biasa.
- `js/logic.js` berisi semua logika murni (jadwal rutin, saldo, nilai aset, ringkasan, format angka) dan dites oleh `test/`.
- `js/db.js` mengurus penyimpanan. Setiap transaksi yang dikaitkan ke tabungan mengubah saldonya dalam satu transaksi database.
- **Setiap kali mengubah file apa pun, naikkan `VERSION` di `sw.js`.** Kalau tidak, HP tetap memakai versi lama dari cache. Setelah versi baru di-upload, aplikasi menampilkan "Versi baru tersedia".

## Cara kerja transaksi rutin

Sebuah transaksi rutin (misalnya Gaji, setiap tanggal 1) dicatat otomatis saat aplikasi dibuka pada atau setelah tanggalnya. Kalau aplikasi beberapa bulan tidak dibuka, semua tanggal yang terlewat ikut dicatat. Tanggal 29–31 jatuh di akhir bulan pada bulan yang lebih pendek. Menghapus transaksi hasil rutin tidak membuatnya dicatat ulang. Menjeda lalu mengaktifkan lagi tidak mencatat bulan-bulan selama dijeda.
