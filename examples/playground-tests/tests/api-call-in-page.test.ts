import { Test, ApiCall, AssertThat } from '@tomationjs/dsl'

const API = 'https://jsonplaceholder.typicode.com'

Test('ApiCall inPage — request is sent from the page context', () => {
  ApiCall(`${API}/posts`)
    .method('GET')
    .status(200)
    .save('firstPostId', '0.id')
    .inPage()
  // The saved value is available to later steps via {{ctx.firstPostId}}
  AssertThat('{{ctx.firstPostId}}').isEqual('1')
  ApiCall(`${API}/posts/{{ctx.firstPostId}}/comments`)
    .method('GET')
    .status(200)
})
