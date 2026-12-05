# Netflix Title Info

[English](README.md) | **Tiếng Việt**

Userscript cho **Tampermonkey** / **Violentmonkey**, dùng trên [netflix.com](https://www.netflix.com/). Script cho biết thời lượng của phim đang xem, và phim có 4K, HDR, Dolby Vision, Dolby Atmos, âm thanh 5.1 hay không.

> Giao diện của script là tiếng Anh. Tên nút và tên trường bên dưới được giữ nguyên, kèm nghĩa tiếng Việt.

## Cài đặt

1. Cài Tampermonkey hoặc Violentmonkey cho trình duyệt.
2. Mở link sau, trình quản lý script sẽ hiện trang cài đặt:
   **https://raw.githubusercontent.com/loooveee/script/main/netflix-title-info/netflix-title-info.user.js**

Cài bằng link này thì script sẽ tự cập nhật.

## Sử dụng

1. Đăng nhập Netflix rồi mở một phim: bấm vào phim ở trang duyệt (địa chỉ sẽ có `?jbv=<id>`), hoặc mở `netflix.com/title/<id>` hay `netflix.com/watch/<id>`.
2. Nút đỏ **ℹ Info** hiện ở góc trên bên phải, ngay dưới thanh menu của Netflix.
3. Bấm vào để mở bảng gồm:

| Trường | Ý nghĩa |
|---|---|
| Title ID | Mã phim trên Netflix |
| Title, Year, Type | Tên phim, năm mới nhất, và `Movie` (phim lẻ) hoặc `Show` (phim bộ) |
| Runtime | Thời lượng, ví dụ `2h 8m` |
| 4K, HDR, Dolby Vision | Định dạng hình ảnh Netflix có cho phim này |
| Atmos, 5.1 Audio | Định dạng âm thanh Netflix có cho phim này |
| Available, Playable | Phim có trong thư viện khu vực của bạn không, và có xem được không |

Bấm lại **ℹ Info** hoặc dấu **✕** để đóng bảng.

## Cách hoạt động

Script gọi API của chính Netflix để lấy thông tin giống như bảng chi tiết phim (truy vấn `DetailModal`), rồi đọc các nhãn định dạng trong kết quả. Trình duyệt tự gửi phiên đăng nhập Netflix của bạn kèm request, nên không cần xuất file cookie.

## Lưu ý

- **Định dạng là những gì Netflix có cho phim**, không phải những gì gói cước hay thiết bị của bạn xem được. Phim ghi 4K vẫn chỉ phát HD nếu gói của bạn không có Ultra HD.
- **"Netflix returned empty data"** (Netflix trả về dữ liệu rỗng) thường là do bạn chưa đăng nhập hoặc phim không có ở khu vực của bạn. Nếu phim nào cũng bị, có thể Netflix đã đổi mã truy vấn; toàn bộ kết quả được in ra console của trình duyệt (F12).
- **Script chỉ gửi request khi bạn bấm ℹ Info.** Nó chỉ kết nối tới `web.prod.cloud.netflix.com`; lần đầu trình quản lý script có thể hỏi bạn cho phép.
