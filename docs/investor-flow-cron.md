# 수급 자동 수집 설정

수급 탭을 열어 둔 브라우저는 5분마다 수집합니다. 이 문서의 외부 Cron을 설정하면
브라우저 접속 여부와 관계없이 평일 장중 10분마다 KOSPI와 KOSDAQ 수급을 저장합니다.

## Vercel 환경 변수

Vercel 프로젝트의 `Production`, `Preview`, `Development`에 아래 값을 추가합니다.

```
CRON_SECRET=충분히_긴_무작위_문자열
```

로컬 개발에는 `.env.local`에 같은 값을 추가합니다. 이 값은 외부 Cron의
`Authorization` 요청 헤더에만 사용하며 브라우저에 노출하지 않습니다.

## 외부 Cron 설정

Vercel Hobby 플랜은 짧은 주기 Cron 실행이 제한될 수 있으므로 `cron-job.org` 같은
외부 Cron 서비스에 아래 작업 3개를 등록합니다. 시간대는 `Asia/Seoul`로 선택합니다.

요청 URL:

```
https://my-stock-app-three.vercel.app/api/investor-trends/intraday?market=ALL
```

요청 방식: `GET`

요청 헤더:

```
Authorization: Bearer {CRON_SECRET 값}
```

일정:

| 시간 | Cron 표현식 |
| --- | --- |
| 평일 08:30, 08:40, 08:50 | `30,40,50 8 * * 1-5` |
| 평일 09:00~19:50, 10분 간격 | `*/10 9-19 * * 1-5` |
| 평일 20:00 | `0 20 * * 1-5` |

모든 호출은 동일한 5분 버킷에 upsert되므로 브라우저의 5분 수집과 겹쳐도
중복 행이 생성되지 않습니다.
