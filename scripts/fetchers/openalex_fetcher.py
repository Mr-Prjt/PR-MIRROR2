from typing import Dict, List, Optional
import re
import requests

from scripts.config import (
    HTTP_HEADERS,
    OPENALEX_DOMAIN_QUERY,
    REQUEST_TIMEOUT,
)

OPENALEX_WORKS_URL = "https://api.openalex.org/works"


def reconstruct_abstract(inverted_index: Optional[Dict[str, List[int]]]) -> str:
    """将 OpenAlex 的 abstract_inverted_index 还原为正常英文摘要。"""
    if not inverted_index or not isinstance(inverted_index, dict):
        return ""
    pos_to_word: Dict[int, str] = {}
    for word, positions in inverted_index.items():
        if not isinstance(positions, list):
            continue
        for pos in positions:
            pos_to_word[pos] = word
    if not pos_to_word:
        return ""
    return " ".join(pos_to_word[i] for i in sorted(pos_to_word.keys())).strip()


def normalize_doi(raw_doi: Optional[str]) -> str:
    if not raw_doi:
        return ""
    doi = str(raw_doi).strip().lower()
    doi = re.sub(r"^https?://(dx\.)?doi\.org/", "", doi)
    return doi.strip()


def normalize_openalex_author_id(author_id: str) -> str:
    aid = str(author_id).strip()
    if "/" in aid:
        aid = aid.rstrip("/").split("/")[-1]
    return aid.upper()


def _extract_journal_info(work: dict) -> Dict[str, str]:
    primary_loc = work.get("primary_location") or {}
    source = primary_loc.get("source") or {}
    journal_name = source.get("display_name") or ""
    issn_l = source.get("issn_l") or ""
    issns = source.get("issn") or []
    issn = issn_l or (issns[0] if issns else "")
    source_id = source.get("id") or ""
    landing_url = primary_loc.get("landing_page_url") or ""
    return {
        "journal": journal_name,
        "issn": issn,
        "openalex_source_id": source_id,
        "landing_url": landing_url,
    }


def _format_authors(authorships: list) -> str:
    names = []
    for a in authorships[:6]:
        author = a.get("author") or {}
        name = author.get("display_name")
        if name:
            names.append(name)
    if not names:
        return ""
    suffix = " et al." if len(authorships) > 6 else ""
    return ", ".join(names) + suffix


def _match_groups_for_work(work: dict, groups: List[dict]) -> List[dict]:
    """核对一篇论文是否属于配置表中的课题组，并判定“本组主导”或“合作参与”。"""
    if not groups:
        return []
    authorships = work.get("authorships") or []
    if not authorships:
        return []

    # 预先按 Author ID 建索引
    id_to_groups: Dict[str, List[dict]] = {}
    for grp in groups:
        for raw_id in grp.get("openalexIds") or []:
            aid = normalize_openalex_author_id(raw_id)
            if aid:
                id_to_groups.setdefault(aid, []).append(grp)

    matched_by_gid: Dict[str, dict] = {}
    for auth in authorships:
        author_obj = auth.get("author") or {}
        raw_aid = author_obj.get("id") or ""
        aid = normalize_openalex_author_id(raw_aid)
        if aid not in id_to_groups:
            continue

        # 提取该作者在这篇文章里的机构名称，用于防重名二次校验
        inst_names = [
            (inst.get("display_name") or "").lower()
            for inst in (auth.get("institutions") or [])
        ]
        raw_affs = [s.lower() for s in (auth.get("raw_affiliation_strings") or [])]
        aff_text = " ".join(inst_names + raw_affs)

        pos = (auth.get("author_position") or "").lower()
        is_corr = bool(auth.get("is_corresponding"))
        role = "本组主导" if (is_corr or pos == "last") else "合作参与"

        for grp in id_to_groups[aid]:
            aff_kws = [k.lower() for k in (grp.get("affiliationKeywords") or []) if k]
            # 若论文带有机构信息且课题组配置了单位关键词，则要求至少命中一个单位词
            if aff_kws and aff_text.strip():
                if not any(kw in aff_text for kw in aff_kws):
                    continue

            gid = grp["groupId"]
            existing = matched_by_gid.get(gid)
            if existing:
                # 同一课题组多位作者同时出现时，“本组主导”优先覆盖“合作参与”
                if role == "本组主导":
                    existing["role"] = "本组主导"
            else:
                matched_by_gid[gid] = {
                    "groupId": gid,
                    "name": grp.get("name") or grp.get("piName") or gid,
                    "region": grp.get("region") or "其他",
                    "role": role,
                }

    return list(matched_by_gid.values())


def _parse_work(work: dict, source_tag: str, groups: List[dict]) -> Optional[dict]:
    title = (work.get("display_name") or work.get("title") or "").strip()
    if not title:
        return None
    doi = normalize_doi(work.get("doi"))
    jinfo = _extract_journal_info(work)
    url = f"https://doi.org/{doi}" if doi else (jinfo["landing_url"] or work.get("id") or "")
    if not url:
        return None

    pub_date = work.get("publication_date") or ""
    abstract = reconstruct_abstract(work.get("abstract_inverted_index"))
    topics = [
        t.get("display_name", "")
        for t in (work.get("topics") or work.get("concepts") or [])
        if t.get("display_name")
    ]
    matched_groups = _match_groups_for_work(work, groups)
    work_type = (work.get("type") or "").lower()
    is_preprint = (
        work_type == "preprint"
        or "arxiv" in jinfo["journal"].lower()
        or "chemrxiv" in jinfo["journal"].lower()
    )

    return {
        "title": title,
        "authors": _format_authors(work.get("authorships") or []),
        "date": pub_date,
        "journal": jinfo["journal"] or ("arXiv Preprint" if is_preprint else "Unknown Journal"),
        "issn": jinfo["issn"],
        "openalex_source_id": jinfo["openalex_source_id"],
        "isPreprint": is_preprint,
        "abstract": abstract,
        "doi": doi,
        "url": url,
        "topics": topics[:8],
        "groups": matched_groups,
        "sources": [source_tag],
    }


def fetch_group_papers(from_date: str, groups: List[dict], batch_size: int = 25) -> List[dict]:
    """轨道 B：按课题组绑定的 OpenAlex Author ID 全量定向抓取（不做关键词过滤）。"""
    all_ids: List[str] = []
    for grp in groups:
        for raw_id in grp.get("openalexIds") or []:
            aid = normalize_openalex_author_id(raw_id)
            if aid and aid not in all_ids:
                all_ids.append(aid)

    if not all_ids:
        return []

    results: List[dict] = []
    for i in range(0, len(all_ids), batch_size):
        batch = all_ids[i : i + batch_size]
        author_filter = "|".join(batch)
        params = {
            "filter": f"authorships.author.id:{author_filter},from_publication_date:{from_date}",
            "sort": "publication_date:desc",
            "per-page": 100,
        }
        try:
            resp = requests.get(
                OPENALEX_WORKS_URL,
                params=params,
                headers=HTTP_HEADERS,
                timeout=REQUEST_TIMEOUT,
            )
            resp.raise_for_status()
            data = resp.json()
            for w in data.get("results") or []:
                parsed = _parse_work(w, "openalex_group", groups)
                # 仅保留真正通过机构校验命中课题组的文章
                if parsed and parsed["groups"]:
                    results.append(parsed)
        except Exception as exc:
            print(f"[WARN] OpenAlex group batch {i // batch_size + 1} failed: {exc}")

    return results


def fetch_domain_papers(from_date: str, groups: List[dict], max_results: int = 100) -> List[dict]:
    """轨道 A：按光电子与光伏检索式在 OpenAlex 广撒网抓取。"""
    params = {
        "search": OPENALEX_DOMAIN_QUERY,
        "filter": f"from_publication_date:{from_date}",
        "sort": "publication_date:desc",
        "per-page": min(max_results, 100),
    }
    results: List[dict] = []
    try:
        resp = requests.get(
            OPENALEX_WORKS_URL,
            params=params,
            headers=HTTP_HEADERS,
            timeout=REQUEST_TIMEOUT,
        )
        resp.raise_for_status()
        data = resp.json()
        for w in data.get("results") or []:
            parsed = _parse_work(w, "openalex_domain", groups)
            if parsed:
                results.append(parsed)
    except Exception as exc:
        print(f"[WARN] OpenAlex domain fetch failed: {exc}")
    return results
