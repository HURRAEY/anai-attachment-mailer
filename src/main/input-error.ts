export class InputError extends Error {}

// 조직 관리자의 승인이 있어야 로그인할 수 있을 때 던진다. 앱이 승인 요청 안내를 띄우는 기준이다.
export class ApprovalRequiredError extends InputError {}
