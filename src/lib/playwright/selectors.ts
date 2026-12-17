/**
 * MINDX AUTOMATION BOT - SELECTORS REPOSITORY
 * Centralized CSS and XPath selectors for MindX LMS and Teaching systems.
 */

export const SELECTORS = {
  // 1. Authentications
  auth: {
    teaching: {
      emailInput: 'input[name="username"]:visible, input[name="email"]:visible, input[type="email"]:visible, input[placeholder*="tên đăng nhập" i]:visible, input[placeholder*="tài khoản" i]:visible, input[placeholder*="username" i]:visible, input[placeholder*="email" i]:visible, input[id*="username" i]:visible, form:has(input[type="password"]) input[type="text"]:visible',
      passwordInput: 'input[name="password"], input[type="password"]',
      submitButton: 'button:has-text("Đăng nhập"), button:has-text("Login"), button:has-text("Sign in"), button[type="submit"]:has-text("Đăng nhập"), form button[type="submit"]',
      loggedInIndicator: '.user-avatar, .user-profile, button:has-text("Đăng xuất"), a[href*="logout"], nav, aside',
    },
    lms: {
      usernameInput: 'input[name="username"], input[name="email"], input[type="email"], input[placeholder*="tài khoản" i], input[placeholder*="email" i], input[placeholder*="tên đăng nhập" i], input[placeholder*="username" i], input[id*="username" i], input[id*="email" i], input:not([type="password"]):not([type="hidden"]):not([type="checkbox"])',
      passwordInput: 'input[name="password"], input[type="password"]',
      submitButton: 'button:has-text("Đăng nhập"), button:has-text("Login"), button:has-text("Sign in"), button[type="submit"]:has-text("Đăng nhập"), form button[type="submit"]',
      loggedInIndicator:
        '.MuiDrawer-paper, .MuiDrawer-paperAnchorDockedLeft, .MuiAppBar-root, .MuiAvatar-root, .MuiSimpleTreeView-root, .avatar, .header-user, .user-name, [data-testid="user-profile"], button:has-text("Đăng xuất"), a[href*="logout"], .ant-layout-sider, .ant-menu, a[href*="class"]',
    },
  },

  // 2. Class List & Navigation
  classes: {
    searchInput: 'input[placeholder*="Search" i], input[placeholder*="Tìm kiếm" i], input[placeholder*="class" i], input[placeholder*="mã lớp" i]',
    tableRow: 'table tbody tr, .class-card, [data-testid="class-row"]',
    rowByClassCode: (code: string) => `tr:has-text("${code}"), .class-card:has-text("${code}")`,
    drawer: 'div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight, .MuiDrawer-modal:not([data-testid="sidebar"]), .ant-drawer, .slide-over, [role="dialog"], .drawer-content',
    drawerTitle: '.MuiTypography-root, .ant-drawer-title, .drawer-header, h2, h3, h4',
    closeDrawerButton: '.MuiDrawer-paperAnchorRight button[aria-label*="close" i], button[aria-label="Close"], button:has-text("✕"), .ant-drawer-close',
  },

  // 3. Tabs in Drawer
  tabs: {
    general: '[role="tab"]:has-text("Thông tin chung"), [role="tab"]:has-text("Information"), [role="tab"]:has-text("General"), button:has-text("Thông tin chung"), button:has-text("Information")',
    schedule: '[role="tab"]:has-text("Lịch học"), [role="tab"]:has-text("Schedule"), [role="tab"]:has-text("Class Sessions"), [role="tab"]:has-text("Sessions"), button:has-text("Lịch học"), button:has-text("Schedule")',
    homework: '[role="tab"]:has-text("Bài tập về nhà"), [role="tab"]:has-text("Homework"), #tab-2, button:has-text("Bài tập về nhà"), button:has-text("Homework")',
    grading: '[role="tab"]:has-text("Chấm bài"), [role="tab"]:has-text("Submission"), [role="tab"]:has-text("Grading"), #tab-3, button:has-text("Chấm bài"), button:has-text("Submission")',
    students: '[role="tab"]:has-text("Học viên"), [role="tab"]:has-text("Students"), [role="tab"]:has-text("Student"), #tab-6, button:has-text("Học viên"), button:has-text("Students")',
    comments: '[role="tab"]:has-text("Comments"), [role="tab"]:has-text("Nhận xét"), #tab-10',
    attendance: '[role="tab"]:has-text("Attendance"), [role="tab"]:has-text("Điểm danh"), #tab-9',
    spck: '[role="tab"]:has-text("Sản phẩm cuối khóa"), [role="tab"]:has-text("SPCK"), [role="tab"]:has-text("Final Project"), button:has-text("Sản phẩm cuối khóa"), button:has-text("SPCK")',
    nextTabArrow: '.ant-tabs-nav-more, button[aria-label="next-tab"], button[aria-label="Next"], .tab-scroll-right, .MuiTabs-scrollButtons',
  },

  // 4. Students Tab & Pagination
  students: {
    table: 'table',
    tableRows: 'table tbody tr',
    rowByStudentName: (name: string) => `table tbody tr:has-text("${name}")`,
    activeSwitch: '.ant-switch, input[type="checkbox"].status-toggle, [role="switch"]',
    activeSwitchChecked: '.ant-switch-checked, [role="switch"][aria-checked="true"]',
    pageSizeSelect: '.ant-pagination-options-size-changer, select.page-size, .pagination-selector',
    paginationNext: '.ant-pagination-next:not(.ant-pagination-disabled), button[aria-label="Next Page"]',
    paginationTotal: '.ant-pagination-total-text, .pagination-count',
  },

  // 5. Grading Tab & Modal
  grading: {
    table: 'table',
    columnHeader: 'table thead th',
    gradeCell: 'table tbody tr td',
    openModalButton: 'button:has-text("Chỉnh sửa"), button:has-text("Chấm điểm"), .btn-grade',
    modal: {
      container: '.ant-modal, [role="dialog"].grade-modal',
      title: '.ant-modal-title, .modal-header h3',
      submissionFileLink: '.submission-file a, a[download], a[href*="download"]',
      downloadButton: 'button[title*="Tải về" i], .anticon-download, button:has(.anticon-download)',
      radioGrade: 'input[type="radio"][value="grade"], label:has-text("Chấm điểm") input',
      radioRedo: 'input[type="radio"][value="redo"], label:has-text("Yêu cầu học sinh làm lại") input',
      scoreInput: 'input[type="number"], input[placeholder*="Điểm" i], .score-input input',
      richTextEditor: '.ck-content, [contenteditable="true"], textarea[placeholder*="nhận xét" i], .ant-input',
      cancelButton: 'button:has-text("Thoát"), button:has-text("Hủy")',
      saveButton: 'button:has-text("Lưu"), button[type="submit"]:has-text("Lưu")',
    },
    lmsTabPanel3: {
      cellActionBtn:
        'button:not([disabled]):has-text("Mark"), button:not([disabled]):has-text("Update"), button:not([disabled]):has-text("Chấm bài"), button:not([disabled]):has-text("Chỉnh sửa")',
      dialog:
        '.MuiDialog-paper[role="dialog"], [role="dialog"][aria-labelledby="alert-dialog-title"]',
      radioMark: 'input[type="radio"][value="MARK"]',
      radioRedo: 'input[type="radio"][value="REDO"]',
      scoreInput:
        'input[placeholder="Input score"], input[placeholder="Nhập điểm số"], input.MuiOutlinedInput-input[type="text"]',
      quillEditor: '.ql-editor[contenteditable="true"], .ql-editor',
      saveButton: 'button:has-text("Save"), button:has-text("Lưu")',
      exitButton: 'button:has-text("Exit"), button:has-text("Thoát")',
    },
  },

  // 6. Session Feedback
  sessionComments: {
    container: 'div[aria-labelledby="class-detail"], .MuiDrawer-paperAnchorRight, .session-feedback-container',
    slotCarouselItem: (slotIndex: number) => `#class-comments-slot-carousel-${slotIndex}, [id*="slot-carousel-${slotIndex}"]`,
    studentRow: (name: string) => `table tbody tr:has-text("${name}"), tr:has-text("${name}")`,
    openModalButton: 'button:has-text("Nhận xét học sinh"), button:has-text("Nhận xét")',
    modal: {
      container: '[role="dialog"]',
      switchToManualSwitch: '[aria-label*="switch to manual mode" i]',
      confirmManualYesButton: 'button:has-text("Yes"), button:has-text("Đồng ý")',
      quillEditor: '.ql-editor[contenteditable="true"]',
      saveButton: 'button:has-text("Save"), button:has-text("Lưu")',
    },
    richTextEditor: '.ql-editor[contenteditable="true"], .ck-content, [contenteditable="true"], textarea',
    saveButton: 'button:has-text("Save"), button:has-text("Lưu nhận xét"), button:has-text("Lưu")',
  },

  // 7. SPCK Upload Form
  spck: {
    container: '.spck-container, .final-project-section',
    spckItem01:
      '.spck-item[data-spck-index="1"], .spck-item:has(h4:has-text("Sản Phẩm Học Viên 01")), .ant-card:has-text("Sản Phẩm Học Viên 01")',
    addSpckButton: 'button:has-text("+ Thêm sản phẩm học viên"), button:has-text("Thêm sản phẩm")',
    titleInput: 'input[placeholder*="Tiêu đề" i], input[name="title"]',
    youtubeInput: 'input[placeholder*="youtube" i], input[placeholder*="Đường dẫn youtube" i]',
    addYoutubeButton: 'button:has-text("+ Thêm"):near(input[placeholder*="youtube" i]), button:has-text("Thêm video")',
    thumbnailUploadButton: 'button:has-text("+ Thay ảnh"), .thumbnail-uploader input[type="file"]',
    imageDropzone: '.image-dropzone, .ant-upload-drag:has-text("hình ảnh")',
    imageFileInput: '.image-dropzone input[type="file"], .ant-upload input[accept*="image"]',
    attachmentDropzone: '.attachment-dropzone, .ant-upload-drag:has-text("Tài liệu")',
    attachmentFileInput: '.attachment-dropzone input[type="file"], .ant-upload input:not([accept*="image"])',
    linkNameInput: 'input[placeholder*="Đặt tên đường dẫn" i]',
    linkUrlInput: 'input[placeholder*="Nhập đường dẫn" i]',
    addLinkButton: 'button:has-text("+ Thêm"):near(input[placeholder*="đường dẫn" i])',
    teacherCommentTextarea: 'textarea[placeholder*="Bình luận" i], textarea[name="teacherComment"]',
    saveButton: 'button:has-text("Lưu"):visible',
  },

  // 8. Common UI Elements
  common: {
    loadingSpinner: '.ant-spin-spinning, .spinner, .loading',
    toastForbidden: '.ant-notification-notice-error:has-text("Forbidden"), .toast-error:has-text("Forbidden"), .Forbidden',
    toastCloseButton: '.ant-notification-notice-close, button.toast-close',
    generalToast: '.ant-message, .ant-notification-notice, .toast',
  },
};
