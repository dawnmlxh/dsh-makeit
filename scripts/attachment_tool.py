"""dsh-makeit 附件解析辅助脚本：PDF 文本、DOCX 正文与安全 ZIP 解压。

只通过 argv 接收参数，stdout 只输出一行 JSON（诊断走 stderr），不执行压缩包内任何文件。
"""
import base64
import json
import os
import stat
import sys
import zipfile


def fail(code, message, **extra):
    payload = {"ok": False, "code": code, "error": str(message)}
    payload.update(extra)
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.exit(0)


def extract_pdf(path, max_pages):
    try:
        try:
            import pymupdf as fitz
        except ImportError:
            import fitz
        doc = fitz.open(path)
        try:
            if doc.needs_pass or doc.is_encrypted:
                fail("pdf_encrypted", "PDF 已加密，需要密码才能读取")
            total_pages = int(doc.page_count)
            page_count = min(total_pages, max_pages)
            pages = []
            for i in range(page_count):
                text = doc.load_page(i).get_text("text") or ""
                pages.append(text.strip())
            joined = "\n\n".join(t for t in pages if t)
            return {
                "ok": True,
                "text": joined,
                "pages": total_pages,
                "extractedPages": page_count,
                "truncatedPages": total_pages > max_pages,
                "nonEmptyPages": sum(1 for t in pages if len(t) >= 8),
            }
        finally:
            doc.close()
    except SystemExit:
        raise
    except Exception as exc:
        fail("pdf_parse_error", f"PDF 解析失败：{exc}")


def extract_docx(path):
    try:
        import docx
        document = docx.Document(path)
        parts = []
        for p in document.paragraphs:
            t = (p.text or "").strip()
            if t:
                parts.append(t)
        table_count = 0
        for table in document.tables:
            table_count += 1
            for row in table.rows:
                cells = [(c.text or "").strip().replace("\n", " ") for c in row.cells]
                if any(cells):
                    parts.append(" | ".join(cells))
        return {
            "ok": True,
            "text": "\n".join(parts),
            "paragraphs": len(document.paragraphs),
            "tables": table_count,
        }
    except Exception as exc:
        fail("docx_parse_error", f"DOCX 解析失败（文件可能损坏或不是有效的 Word 文档）：{exc}")


def is_within(base, target):
    base_real = os.path.realpath(base)
    target_real = os.path.realpath(target)
    try:
        common = os.path.commonpath([base_real, target_real])
    except ValueError:
        return False
    return common == base_real


def safe_rel_path(raw_name):
    name = (raw_name or "").replace("\\", "/")
    if not name or "\x00" in name:
        return None, "空文件名"
    if name.startswith("/") or name.startswith("//") or (len(name) >= 2 and name[1] == ":"):
        return None, f"绝对路径已拒绝：{name}"
    parts = name.split("/")
    clean = []
    for part in parts:
        if part in ("", "."):
            continue
        if part == ".." or part in ("...",):
            return None, f"路径穿越已拒绝：{name}"
        if any(ch in part for ch in ('<', '>', ':', '"', '|', '?', '*')):
            return None, f"文件名含非法字符：{part}"
        clean.append(part)
    if not clean:
        return None, "空目录"
    return "/".join(clean), None


def unzip_safe(path, out_dir, limits, depth):
    max_bytes = int(limits.get("maxUnpackedBytes", 150 * 1024 * 1024))
    max_files = int(limits.get("maxFiles", 200))
    max_entry_bytes = int(limits.get("maxEntryBytes", 25 * 1024 * 1024))
    entries_out = []
    total_unpacked = 0
    extracted_count = 0
    try:
        with zipfile.ZipFile(path, "r") as zf:
            infos = zf.infolist()
            for info in infos:
                item = {
                    "name": info.filename,
                    "size": int(info.file_size),
                    "isDir": info.is_dir(),
                    "status": "ok",
                }
                rel, err = safe_rel_path(info.filename)
                mode = (info.external_attr >> 16) & 0xFFFF
                if info.is_dir() or (rel and rel.endswith("/")):
                    item["isDir"] = True
                    entries_out.append(item)
                    continue
                if err:
                    item["status"] = "skipped"
                    item["reason"] = err
                    entries_out.append(item)
                    continue
                item["relPath"] = rel
                if mode and stat.S_ISLNK(mode):
                    item["status"] = "skipped"
                    item["reason"] = "符号链接已拒绝"
                    entries_out.append(item)
                    continue
                if info.flag_bits & 0x1:
                    item["status"] = "failed"
                    item["reason"] = "加密 ZIP 条目（已加密内容未解压；请解除密码后重新压缩）"
                    entries_out.append(item)
                    continue
                if info.file_size > max_entry_bytes:
                    item["status"] = "skipped"
                    item["reason"] = f"内部文件超过单文件上限（{round(max_entry_bytes / 1048576, 1)} MB）"
                    entries_out.append(item)
                    continue
                if extracted_count >= max_files:
                    item["status"] = "skipped"
                    item["reason"] = f"压缩包内文件数超过上限（{max_files}）"
                    entries_out.append(item)
                    continue
                if total_unpacked + info.file_size > max_bytes:
                    item["status"] = "skipped"
                    item["reason"] = f"解压后总大小超过上限（{round(max_bytes / 1048576, 1)} MB）"
                    entries_out.append(item)
                    continue
                dest = os.path.join(out_dir, *rel.split("/"))
                if not is_within(out_dir, dest):
                    item["status"] = "skipped"
                    item["reason"] = f"目标路径越界已拒绝：{rel}"
                    entries_out.append(item)
                    continue
                try:
                    os.makedirs(os.path.dirname(dest), exist_ok=True)
                    written = 0
                    with zf.open(info, "r") as src, open(dest, "wb") as dst:
                        while True:
                            chunk = src.read(1024 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > max_entry_bytes or total_unpacked + written > max_bytes:
                                raise ValueError("实际解压大小超过声明或上限")
                            dst.write(chunk)
                    total_unpacked += written
                    extracted_count += 1
                    item["extractedPath"] = dest
                    item["extractedBytes"] = written
                    item["depth"] = depth
                except Exception as exc:
                    item["status"] = "failed"
                    item["reason"] = f"解压失败：{exc}"
                entries_out.append(item)
    except zipfile.BadZipFile:
        fail("zip_corrupt", "ZIP 文件损坏或不是有效的 ZIP 压缩包")
    except RuntimeError as exc:
        # zipfile 对整体加密目录/密码保护抛 RuntimeError
        msg = str(exc)
        code = "zip_encrypted" if ("password" in msg.lower() or "encrypted" in msg.lower()) else "zip_error"
        fail(code, f"ZIP 无法读取：{msg}")
    except Exception as exc:
        fail("zip_error", f"ZIP 解压异常：{exc}")
    return {
        "ok": True,
        "entries": entries_out,
        "totalUnpackedBytes": total_unpacked,
        "extractedCount": extracted_count,
    }


def main():
    if len(sys.argv) < 3:
        fail("bad_args", "参数不足")
    action = sys.argv[1]
    target = sys.argv[2]
    payload = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
    if not os.path.isfile(target):
        fail("not_found", "待解析文件不存在")
    if action == "pdf":
        result = extract_pdf(target, int(payload.get("maxPages", 100)))
    elif action == "docx":
        result = extract_docx(target)
    elif action == "unzip":
        out_dir = payload.get("outDir") or ""
        if not out_dir:
            fail("bad_args", "缺少解压输出目录")
        os.makedirs(out_dir, exist_ok=True)
        result = unzip_safe(target, out_dir, payload.get("limits") or {}, int(payload.get("depth", 1)))
    else:
        fail("bad_args", f"未知动作：{action}")
        return
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
